use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};

use windows::core::{BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Data::Xml::Dom::XmlDocument;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
use windows::Win32::Foundation::{LPARAM, RECT, RPC_E_CHANGED_MODE};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::{
    DesktopWallpaper, IDesktopWallpaper, DESKTOP_WALLPAPER_POSITION, DWPOS_CENTER, DWPOS_FILL,
    DWPOS_FIT, DWPOS_SPAN, DWPOS_STRETCH, DWPOS_TILE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    SystemParametersInfoW, MONITORINFOF_PRIMARY, SPIF_SENDCHANGE, SPIF_UPDATEINIFILE,
    SPI_GETDESKWALLPAPER, SPI_SETDESKWALLPAPER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;

use crate::config::{app_data_dir, originals_dir, WallpaperFit};
use crate::platform::{ApplyWallpaperResult, MonitorInfo};

#[cfg(debug_assertions)]
const APP_USER_MODEL_ID: &str = "com.pane.app.test";
#[cfg(not(debug_assertions))]
const APP_USER_MODEL_ID: &str = "com.pane.app";
const RUN_KEY_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(debug_assertions)]
const RUN_VALUE_NAME: &str = "PaneTestSyncAgent";
#[cfg(not(debug_assertions))]
const RUN_VALUE_NAME: &str = "Pane";
const EMBEDDED_ICON_128: &[u8] = include_bytes!("../../icons/128x128.png");

struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    fn init() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let should_uninit = hr.is_ok();
        if hr.is_err() && hr != RPC_E_CHANGED_MODE {
            // Non-fatal; COM calls will report detailed error if unusable
        }
        Self { should_uninit }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn clean_windows_path(path: &Path) -> Result<String, String> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("Failed resolving cwd: {e}"))?
            .join(path)
    };
    let canonical = fs::canonicalize(&abs).unwrap_or(abs);
    let raw = canonical.to_string_lossy().to_string();
    Ok(raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string())
}

fn map_fit_to_dwpos(fit: WallpaperFit) -> DESKTOP_WALLPAPER_POSITION {
    match fit {
        WallpaperFit::Fill => DWPOS_FILL,
        WallpaperFit::Fit => DWPOS_FIT,
        WallpaperFit::Stretch => DWPOS_STRETCH,
        WallpaperFit::Tile => DWPOS_TILE,
        WallpaperFit::Center => DWPOS_CENTER,
        WallpaperFit::Span => DWPOS_SPAN,
    }
}

fn apply_registry_fit(fit: WallpaperFit) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let desktop = hkcu
        .open_subkey_with_flags(r"Control Panel\Desktop", KEY_READ | KEY_WRITE)
        .map_err(|e| format!("Failed opening Desktop registry key: {e}"))?;

    let (style, tile) = match fit {
        WallpaperFit::Fill => ("10", "0"),
        WallpaperFit::Fit => ("6", "0"),
        WallpaperFit::Stretch => ("2", "0"),
        WallpaperFit::Tile => ("0", "1"),
        WallpaperFit::Center => ("0", "0"),
        WallpaperFit::Span => ("22", "0"),
    };

    desktop
        .set_value("WallpaperStyle", &style)
        .map_err(|e| format!("Failed setting WallpaperStyle: {e}"))?;
    desktop
        .set_value("TileWallpaper", &tile)
        .map_err(|e| format!("Failed setting TileWallpaper: {e}"))?;
    Ok(())
}

pub fn get_current_wallpaper() -> Result<Option<String>, String> {
    let mut buf = vec![0u16; 1024];
    let res = unsafe {
        SystemParametersInfoW(
            SPI_GETDESKWALLPAPER,
            buf.len() as u32,
            Some(buf.as_mut_ptr() as *mut c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    res.map_err(|e| format!("SystemParametersInfoW(SPI_GETDESKWALLPAPER) failed: {e}"))?;

    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    if s.is_empty() {
        Ok(None)
    } else {
        Ok(Some(s))
    }
}

pub fn get_monitor_wallpaper(monitor_id: &str) -> Result<Option<String>, String> {
    let _com = ComGuard::init();
    let wide_mid = to_wide_null(monitor_id);
    let res: windows::core::Result<String> = (|| unsafe {
        let desktop: IDesktopWallpaper =
            CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)?;
        let pwstr: PWSTR = desktop.GetWallpaper(PCWSTR(wide_mid.as_ptr()))?;
        let s = pwstr.to_string().unwrap_or_default();
        CoTaskMemFree(Some(pwstr.0 as *const c_void));
        Ok(s)
    })();

    match res {
        Ok(s) if !s.trim().is_empty() => Ok(Some(s.trim().to_string())),
        Ok(_) => Ok(None),
        Err(e) => Err(format!("IDesktopWallpaper::GetWallpaper failed: {e}")),
    }
}

/// Queries the active desktop wallpaper path(s) via Windows 10/11 `IDesktopWallpaper` COM API
/// so manual wallpaper changes made in Settings, Photos, Solid Color, or per-monitor setups are
/// detected accurately. When `monitor_id` is `Some`, NEVER falls back to stale global SPI!
pub fn get_active_desktop_wallpapers(
    monitor_id: Option<&str>,
) -> Result<Vec<Option<String>>, String> {
    if let Some(mid) = monitor_id {
        return Ok(vec![get_monitor_wallpaper(mid)?]);
    }

    let _com = ComGuard::init();
    let com_res: windows::core::Result<Vec<Option<String>>> = (|| unsafe {
        let desktop: IDesktopWallpaper =
            CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)?;
        let count = desktop.GetMonitorDevicePathCount()?;
        let mut out = Vec::new();
        for idx in 0..count {
            let pwstr: PWSTR = desktop.GetMonitorDevicePathAt(idx)?;
            let id = pwstr.to_string().unwrap_or_default();
            CoTaskMemFree(Some(pwstr.0 as *const c_void));
            if id.is_empty() {
                continue;
            }
            let wide_id = to_wide_null(&id);
            // Skip detached/disconnected displays (GetMonitorRECT fails for non-attached monitors
            // per Win32 IDesktopWallpaper docs; including them would falsely trigger manual-change skip!)
            if desktop.GetMonitorRECT(PCWSTR(wide_id.as_ptr())).is_err() {
                continue;
            }
            if let Ok(wall_pwstr) = desktop.GetWallpaper(PCWSTR(wide_id.as_ptr())) {
                let s = wall_pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(wall_pwstr.0 as *const c_void));
                let trimmed = s.trim();
                out.push(if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                });
            }
        }
        Ok(out)
    })();

    if let Ok(list) = com_res {
        if !list.is_empty() {
            return Ok(list);
        }
    }
    Ok(vec![get_current_wallpaper()?])
}

fn detect_backup_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("jpg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        return Some("bmp");
    }
    None
}

/// Rules 1 & 8: Verifies and copies the user's real current Windows Desktop wallpaper into an
/// isolated `originals/` directory BEFORE any temporary wallpaper is applied.
/// Returns `Err` if no readable, valid image file can be backed up (never fakes success).
pub fn backup_original_wallpaper_verified(
    reported_path: Option<&str>,
    monitor_id: Option<&str>,
) -> Result<String, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(mid) = monitor_id {
        if let Ok(Some(mon_path)) = get_monitor_wallpaper(mid) {
            candidates.push(PathBuf::from(mon_path));
        }
    }
    if let Some(p) = reported_path {
        if !p.trim().is_empty() {
            candidates.push(PathBuf::from(p));
        }
    }
    // Windows always caches the active rendered desktop wallpaper in TranscodedWallpaper
    if let Some(roaming) = dirs::config_dir() {
        candidates.push(
            roaming
                .join("Microsoft")
                .join("Windows")
                .join("Themes")
                .join("TranscodedWallpaper"),
        );
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    let wall_dir_lower = crate::config::wallpapers_dir().to_string_lossy().to_lowercase();
    let is_pane_rendered = |p: &PathBuf| -> bool {
        let lower = p.to_string_lossy().to_lowercase();
        !wall_dir_lower.is_empty() && lower.starts_with(&wall_dir_lower)
    };

    for src in candidates {
        if !src.exists() || !src.is_file() || is_pane_rendered(&src) {
            continue;
        }
        let Ok(bytes) = fs::read(&src) else {
            continue;
        };
        if bytes.len() < 16 {
            continue;
        }
        let Some(ext) = detect_backup_ext(&bytes) else {
            continue;
        };
        let dst = originals_dir().join(format!("windows-original-{ts}.{ext}"));
        if fs::write(&dst, &bytes).is_ok() {
            if let Ok(meta) = fs::metadata(&dst) {
                if meta.len() >= 16 {
                    return Ok(dst.to_string_lossy().to_string());
                }
            }
        }
    }

    Err(
        "Unable to safely back up your current Windows desktop wallpaper. Temporary wallpaper was not applied so your original wallpaper stays protected."
            .into(),
    )
}

pub fn backup_original_wallpaper_if_needed(reported_path: Option<&str>) -> Option<String> {
    backup_original_wallpaper_verified(reported_path, None).ok()
}

unsafe extern "system" fn enum_monitor_cb(
    hmonitor: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<MonitorInfo>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;

    if GetMonitorInfoW(hmonitor, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
        let rc = info.monitorInfo.rcMonitor;
        let end = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let name = String::from_utf16_lossy(&info.szDevice[..end]);
        let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        list.push(MonitorInfo {
            id: name.clone(),
            name: if is_primary {
                format!("{name} (Primary)")
            } else {
                name
            },
            width: rc.right - rc.left,
            height: rc.bottom - rc.top,
            x: rc.left,
            y: rc.top,
            is_primary,
        });
    }
    BOOL(1)
}

fn list_monitors_gdi() -> Vec<MonitorInfo> {
    let mut monitors: Vec<MonitorInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_monitor_cb),
            LPARAM(&mut monitors as *mut Vec<MonitorInfo> as isize),
        );
    }
    monitors
}

pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    let _com = ComGuard::init();
    let gdi_monitors = list_monitors_gdi();

    let com_result: windows::core::Result<Vec<MonitorInfo>> = (|| unsafe {
        let desktop: IDesktopWallpaper =
            CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)?;
        let count = desktop.GetMonitorDevicePathCount()?;
        let mut results = Vec::new();
        for idx in 0..count {
            let pwstr: PWSTR = desktop.GetMonitorDevicePathAt(idx)?;
            let id = pwstr.to_string().unwrap_or_default();
            CoTaskMemFree(Some(pwstr.0 as *const c_void));

            if id.is_empty() {
                continue;
            }
            let wide_id = to_wide_null(&id);
            if let Ok(rc) = desktop.GetMonitorRECT(PCWSTR(wide_id.as_ptr())) {
                let is_primary = rc.left == 0 && rc.top == 0;
                let width = rc.right - rc.left;
                let height = rc.bottom - rc.top;
                let label = if is_primary {
                    format!("Display {} ({}x{}, Primary)", idx + 1, width, height)
                } else {
                    format!("Display {} ({}x{})", idx + 1, width, height)
                };
                results.push(MonitorInfo {
                    id,
                    name: label,
                    width,
                    height,
                    x: rc.left,
                    y: rc.top,
                    is_primary,
                });
            }
        }
        Ok(results)
    })();

    match com_result {
        Ok(list) if !list.is_empty() => Ok(list),
        _ => Ok(gdi_monitors),
    }
}

pub fn apply_wallpaper_file(
    image_path: &Path,
    monitor_id: Option<&str>,
    fit: WallpaperFit,
) -> Result<ApplyWallpaperResult, String> {
    if !image_path.exists() {
        return Err(format!("Wallpaper image does not exist: {}", image_path.display()));
    }

    let clean_path = clean_windows_path(image_path)?;
    let previous = get_current_wallpaper().ok().flatten();
    let wide_path = to_wide_null(&clean_path);

    let _com = ComGuard::init();
    let com_res: windows::core::Result<()> = (|| unsafe {
        let desktop: IDesktopWallpaper =
            CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)?;
        desktop.SetPosition(map_fit_to_dwpos(fit))?;

        if let Some(mid) = monitor_id {
            let wide_mid = to_wide_null(mid);
            desktop.SetWallpaper(PCWSTR(wide_mid.as_ptr()), PCWSTR(wide_path.as_ptr()))?;
        } else {
            desktop.SetWallpaper(PCWSTR::null(), PCWSTR(wide_path.as_ptr()))?;
        }
        Ok(())
    })();

    if com_res.is_ok() {
        // Also refresh SPI_SETDESKWALLPAPER when applying globally so legacy queries stay synchronized
        if monitor_id.is_none() {
            let _ = apply_registry_fit(fit);
            unsafe {
                let _ = SystemParametersInfoW(
                    SPI_SETDESKWALLPAPER,
                    0,
                    Some(wide_path.as_ptr() as *mut c_void),
                    SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
                );
            }
        }
        return Ok(ApplyWallpaperResult {
            applied: true,
            path: clean_path,
            monitor_id: monitor_id.map(str::to_string),
            fit,
            method: if monitor_id.is_some() {
                "Win32 IDesktopWallpaper (Per-Monitor COM)".into()
            } else {
                "Win32 IDesktopWallpaper + SystemParametersInfoW".into()
            },
            previous_wallpaper_path: previous,
        });
    }

    // Fallback to classic SystemParametersInfoW + Registry fit
    apply_registry_fit(fit)?;
    unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide_path.as_ptr() as *mut c_void),
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        )
        .map_err(|e| format!("SystemParametersInfoW(SPI_SETDESKWALLPAPER) failed: {e}"))?;
    }

    Ok(ApplyWallpaperResult {
        applied: true,
        path: clean_path,
        monitor_id: None,
        fit,
        method: "Win32 SystemParametersInfoW (Fallback)".into(),
        previous_wallpaper_path: previous,
    })
}

pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    set_autostart_for_value(RUN_VALUE_NAME, enabled)
}

fn set_autostart_for_value(value_name: &str, enabled: bool) -> Result<bool, String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let run_key = hkcu
        .open_subkey_with_flags(RUN_KEY_PATH, KEY_READ | KEY_WRITE)
        .map_err(|e| format!("Failed opening Windows Run registry key: {e}"))?;

    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed resolving executable path: {e}"))?;
        let data_dir = app_data_dir();
        let data_dir_clean = data_dir
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_string();
        let command = format!(
            "\"{}\" --sync-agent --data-dir \"{}\"",
            exe.to_string_lossy(),
            data_dir_clean
        );
        run_key
            .set_value(value_name, &command)
            .map_err(|e| format!("Failed writing startup registry value: {e}"))?;
        Ok(true)
    } else {
        match run_key.delete_value(value_name) {
            Ok(()) => Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("Failed removing startup registry value: {e}")),
        }
    }
}

pub fn get_autostart_enabled() -> Result<bool, String> {
    get_autostart_enabled_for_value(RUN_VALUE_NAME)
}

fn get_autostart_enabled_for_value(value_name: &str) -> Result<bool, String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let run_key = hkcu
        .open_subkey_with_flags(RUN_KEY_PATH, KEY_READ)
        .map_err(|e| format!("Failed reading Windows Run registry key: {e}"))?;
    let val: Result<String, _> = run_key.get_value(value_name);
    Ok(val.is_ok())
}

fn ensure_app_user_model_id() -> PathBuf {
    let icon_path = app_data_dir().join("pane-icon.png");
    if !icon_path.exists() {
        let _ = fs::write(&icon_path, EMBEDDED_ICON_128);
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let subkey = format!(r"Software\Classes\AppUserModelId\{APP_USER_MODEL_ID}");
    if let Ok((key, _)) = hkcu.create_subkey(&subkey) {
        #[cfg(debug_assertions)]
        let display_name = "Pane Test";
        #[cfg(not(debug_assertions))]
        let display_name = "Pane";
        let _ = key.set_value("DisplayName", &display_name);
        if let Ok(clean_icon) = clean_windows_path(&icon_path) {
            let _ = key.set_value("IconUri", &clean_icon);
        }
    }
    icon_path
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn show_toast_notification(
    title: &str,
    body: &str,
    hero_image_path: Option<&Path>,
) -> Result<String, String> {
    ensure_app_user_model_id();

    let hero_xml = if let Some(img) = hero_image_path {
        if let Ok(clean) = clean_windows_path(img) {
            let file_uri = format!("file:///{}", clean.replace('\\', "/"));
            format!(
                r#"<image placement="hero" src="{}"/>"#,
                xml_escape(&file_uri)
            )
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let xml = format!(
        r#"<toast><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text>{}</binding></visual></toast>"#,
        xml_escape(title),
        xml_escape(body),
        hero_xml
    );

    let doc = XmlDocument::new().map_err(|e| format!("XmlDocument::new failed: {e}"))?;
    doc.LoadXml(&HSTRING::from(xml))
        .map_err(|e| format!("XmlDocument::LoadXml failed: {e}"))?;

    let toast = ToastNotification::CreateToastNotification(&doc)
        .map_err(|e| format!("CreateToastNotification failed: {e}"))?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        APP_USER_MODEL_ID,
    ))
    .map_err(|e| format!("CreateToastNotifierWithId failed: {e}"))?;

    notifier
        .Show(&toast)
        .map_err(|e| format!("ToastNotifier::Show failed: {e}"))?;

    Ok(format!("WinRT ToastNotificationManager ({APP_USER_MODEL_ID})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enumerates_real_windows_monitors() {
        let monitors = list_monitors().expect("enumerate Windows monitors");
        assert!(
            !monitors.is_empty(),
            "Expected at least 1 connected Windows display monitor"
        );
        for m in &monitors {
            assert!(m.width > 0 && m.height > 0);
        }
    }

    #[test]
    fn toggles_windows_autostart_registry_cleanly() {
        // Use an isolated throwaway Run value so unit tests NEVER touch real "Pane" or "PaneTestSyncAgent"!
        const TEST_RUN_VALUE: &str = "PaneUnitTestAutostart_Isolated";
        let _ = set_autostart_for_value(TEST_RUN_VALUE, false);
        assert!(set_autostart_for_value(TEST_RUN_VALUE, true).expect("enable autostart"));
        assert!(get_autostart_enabled_for_value(TEST_RUN_VALUE).expect("verify enabled"));
        assert!(!set_autostart_for_value(TEST_RUN_VALUE, false).expect("disable autostart"));
        assert!(!get_autostart_enabled_for_value(TEST_RUN_VALUE).expect("verify disabled"));
    }
}
