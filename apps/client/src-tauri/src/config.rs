use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

static CUSTOM_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_app_data_dir(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = CUSTOM_DATA_DIR.set(dir);
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WallpaperFit {
    Fill,
    Fit,
    Stretch,
    Tile,
    Center,
    Span,
}

impl Default for WallpaperFit {
    fn default() -> Self {
        Self::Fill
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum OverlayCorner {
    TopRight,
    BottomRight,
    TopLeft,
    BottomLeft,
}

impl Default for OverlayCorner {
    fn default() -> Self {
        Self::BottomRight
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeActiveTempWallpaper {
    pub id: String,
    pub version: u64,
    pub dela_id: String,
    pub dela_title: String,
    pub sender_display_name: String,
    pub revert_at_epoch_ms: u64,
    #[serde(default)]
    pub original_local_path: Option<String>,
    #[serde(default)]
    pub applied_local_path: Option<String>,
    #[serde(default)]
    pub original_asset_id: Option<String>,
    #[serde(default)]
    pub original_wallpaper_version: u64,
    #[serde(default)]
    pub kept_permanent: bool,
}

fn normalize_desktop_wallpaper_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    Some(stripped.replace('/', "\\").to_ascii_lowercase())
}

/// Returns `true` when the OS reports that ANY active monitor's desktop wallpaper no longer
/// matches the temporary wallpaper file Dela applied — proving the user manually changed their
/// desktop wallpaper (including Windows 11 Settings image change, Solid Color `""`, or
/// per-monitor change on another display) so auto-revert MUST NOT overwrite their choice.
///
/// If `expected_applied_path` is unknown or `observed_monitor_paths` is empty (OS query error),
/// returns `false` (fail-safe to normal revert rather than stranding a temporary wallpaper).
pub fn did_user_manually_change_desktop_wallpaper_for_paths(
    expected_applied_path: Option<&str>,
    observed_monitor_paths: &[Option<String>],
) -> bool {
    let Some(expected) = expected_applied_path.and_then(normalize_desktop_wallpaper_path) else {
        return false;
    };
    if observed_monitor_paths.is_empty() {
        return false;
    }
    for observed in observed_monitor_paths {
        match observed.as_deref().and_then(normalize_desktop_wallpaper_path) {
            // User switched desktop background to Solid Color (`""`) after Dela applied an image!
            None => return true,
            Some(current) => {
                if current != expected {
                    return true;
                }
            }
        }
    }
    false
}

/// Convenience wrapper for single-path checks.
pub fn did_user_manually_change_desktop_wallpaper(
    expected_applied_path: Option<&str>,
    current_system_path: Option<&str>,
) -> bool {
    let Some(current) = current_system_path else {
        return false;
    };
    did_user_manually_change_desktop_wallpaper_for_paths(
        expected_applied_path,
        &[Some(current.to_string())],
    )
}

pub fn should_trigger_local_revert(
    active: &Option<NativeActiveTempWallpaper>,
    now_epoch_ms: u64,
) -> bool {
    let Some(item) = active else {
        return false;
    };
    if item.kept_permanent || item.revert_at_epoch_ms == 0 {
        return false;
    }
    now_epoch_ms >= item.revert_at_epoch_ms
}

pub fn has_active_temp_wallpaper(cfg: &NativeIntegrationConfig) -> bool {
    cfg.active_temp_wallpaper
        .as_ref()
        .map(|t| !t.kept_permanent)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginalBackupPlan {
    /// Rules 2, 3, 4: A temporary wallpaper is already active and the pre-temporary original backup
    /// is verified on disk -> MUST lock and reuse it; NEVER overwrite with the previous temp image!
    ReuseLockedOriginal,
    /// Rules 1, 5: No temporary wallpaper is currently active -> capture the real current OS system
    /// wallpaper right now before applying the first temporary wallpaper.
    CaptureFreshSystemOriginal,
    /// Rule 8: A temporary wallpaper is active but its original backup is missing/corrupt -> MUST
    /// NOT snapshot the active temporary wallpaper as the "original"!
    AbortMissingLockedOriginal,
}

pub fn decide_temp_original_backup_plan(
    has_active_temp: bool,
    locked_original_valid: bool,
) -> OriginalBackupPlan {
    if has_active_temp {
        if locked_original_valid {
            OriginalBackupPlan::ReuseLockedOriginal
        } else {
            OriginalBackupPlan::AbortMissingLockedOriginal
        }
    } else {
        OriginalBackupPlan::CaptureFreshSystemOriginal
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct NativeIntegrationConfig {
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    pub auto_apply_dela_id: Option<String>,
    pub auto_apply_enabled: bool,
    pub wallpaper_fit: WallpaperFit,
    pub monitor_id: Option<String>,
    pub original_wallpaper_path: Option<String>,
    pub last_applied_wallpaper_path: Option<String>,
    pub minimize_to_tray_on_close: bool,
    pub launch_on_startup: bool,
    pub notifications_enabled: bool,
    pub notify_on_sticky_note: bool,
    pub notify_on_wallpaper_update: bool,
    pub sticky_overlay_enabled: bool,
    pub sticky_overlay_always_on_top: bool,
    pub sticky_overlay_corner: OverlayCorner,
    #[serde(default)]
    pub active_temp_wallpaper: Option<NativeActiveTempWallpaper>,
}

impl Default for NativeIntegrationConfig {
    fn default() -> Self {
        Self {
            server_url: None,
            device_id: None,
            auto_apply_dela_id: None,
            auto_apply_enabled: false,
            wallpaper_fit: WallpaperFit::Fill,
            monitor_id: None,
            original_wallpaper_path: None,
            last_applied_wallpaper_path: None,
            minimize_to_tray_on_close: true,
            launch_on_startup: false, // Explicit user consent required
            notifications_enabled: true,
            notify_on_sticky_note: true,
            notify_on_wallpaper_update: true,
            sticky_overlay_enabled: true,
            sticky_overlay_always_on_top: true,
            sticky_overlay_corner: OverlayCorner::BottomRight,
            active_temp_wallpaper: None,
        }
    }
}

pub fn app_data_dir() -> PathBuf {
    if let Some(dir) = CUSTOM_DATA_DIR.get() {
        let _ = fs::create_dir_all(dir);
        return dir.clone();
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(raw) = std::env::var("DELA_TEST_DATA_DIR") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let dir = PathBuf::from(trimmed);
                let _ = fs::create_dir_all(&dir);
                return dir;
            }
        }
        // Never share the production `%LOCALAPPDATA%\Dela` data/DPAPI vault in debug test builds!
        let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
        let dir = base.join("DelaTest");
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    #[cfg(not(debug_assertions))]
    {
        let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
        let dir = base.join("Dela");
        let _ = fs::create_dir_all(&dir);
        dir
    }
}

pub fn wallpapers_dir() -> PathBuf {
    let dir = app_data_dir().join("wallpapers");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn originals_dir() -> PathBuf {
    let dir = app_data_dir().join("originals");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn config_file_path() -> PathBuf {
    app_data_dir().join("native_config.json")
}

pub fn load_config_from_path(path: &PathBuf) -> NativeIntegrationConfig {
    for attempt in 0..5 {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(cfg) => return cfg,
                Err(_) if attempt < 4 => {
                    std::thread::sleep(std::time::Duration::from_millis(25 * (attempt + 1) as u64));
                }
                Err(_) => return NativeIntegrationConfig::default(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return NativeIntegrationConfig::default();
            }
            Err(_) if attempt < 4 => {
                std::thread::sleep(std::time::Duration::from_millis(25 * (attempt + 1) as u64));
            }
            Err(_) => return NativeIntegrationConfig::default(),
        }
    }
    NativeIntegrationConfig::default()
}

pub fn save_config_to_path(
    path: &PathBuf,
    config: &NativeIntegrationConfig,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed serializing config: {e}"))?;
    // D-08 + WIN-H8: Atomic temp-file write + retried rename so concurrent GUI and `--sync-agent`
    // accesses never lose updates to transient Windows sharing violations.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(
        "{}.{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("native_config.json"),
        std::process::id(),
        nanos
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, &json).map_err(|e| format!("Failed writing temp config: {e}"))?;
    let mut last_err = None;
    for attempt in 0..5 {
        match fs::rename(&tmp_path, path) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) => {
                last_err = Some(e);
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(25 * (attempt + 1) as u64));
                }
            }
        }
    }
    if let Some(rename_err) = last_err {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed committing config atomically: {rename_err}"));
    }
    Ok(())
}

pub fn load_config() -> NativeIntegrationConfig {
    load_config_from_path(&config_file_path())
}

pub fn save_config(config: &NativeIntegrationConfig) -> Result<(), String> {
    save_config_to_path(&config_file_path(), config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_and_reloads_native_config() {
        let tmp = std::env::temp_dir().join(format!(
            "dela-config-test-{}.json",
            std::process::id()
        ));
        let mut cfg = NativeIntegrationConfig::default();
        assert!(!cfg.launch_on_startup);
        cfg.auto_apply_dela_id = Some("dela-123".into());
        cfg.auto_apply_enabled = true;
        cfg.wallpaper_fit = WallpaperFit::Fit;
        cfg.sticky_overlay_corner = OverlayCorner::TopRight;

        save_config_to_path(&tmp, &cfg).expect("save config");
        let loaded = load_config_from_path(&tmp);
        assert_eq!(loaded, cfg);

        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn loads_partial_json_config_with_server_url_preserving_defaults() {
        let tmp = std::env::temp_dir().join(format!(
            "dela-config-partial-test-{}.json",
            std::process::id()
        ));
        fs::write(&tmp, r#"{ "serverUrl": "http://127.0.0.1:4100" }"#).expect("write partial json");
        let loaded = load_config_from_path(&tmp);
        assert_eq!(loaded.server_url.as_deref(), Some("http://127.0.0.1:4100"));
        assert!(!loaded.launch_on_startup);
        assert!(loaded.minimize_to_tray_on_close);
        assert!(loaded.active_temp_wallpaper.is_none());
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn persists_active_temp_wallpaper_and_evaluates_24h_revert_trigger_safely() {
        let tmp = std::env::temp_dir().join(format!(
            "dela-config-temp-wall-test-{}.json",
            std::process::id()
        ));
        let revert_at = 1_800_000_000_000u64;
        let active = NativeActiveTempWallpaper {
            id: "temp-win-1".into(),
            version: 2,
            dela_id: "dela-1".into(),
            dela_title: "Maya".into(),
            sender_display_name: "Maya".into(),
            revert_at_epoch_ms: revert_at,
            original_local_path: Some("C:\\Wallpapers\\orig.png".into()),
            applied_local_path: Some("C:\\DelaTest\\wallpapers\\dela-1-seq-2.png".into()),
            original_asset_id: Some("asset-orig-1".into()),
            original_wallpaper_version: 1,
            kept_permanent: false,
        };
        let mut cfg = NativeIntegrationConfig::default();
        cfg.active_temp_wallpaper = Some(active.clone());
        save_config_to_path(&tmp, &cfg).expect("save config with temp wallpaper");
        let loaded = load_config_from_path(&tmp);
        assert_eq!(loaded.active_temp_wallpaper, Some(active.clone()));

        // Before deadline -> do NOT revert
        assert!(!should_trigger_local_revert(&loaded.active_temp_wallpaper, revert_at - 1));
        // At/after deadline -> MUST revert
        assert!(should_trigger_local_revert(&loaded.active_temp_wallpaper, revert_at));
        assert!(should_trigger_local_revert(&loaded.active_temp_wallpaper, revert_at + 60_000));
        // Keep permanent -> NEVER revert
        let mut perm = active;
        perm.kept_permanent = true;
        assert!(!should_trigger_local_revert(&Some(perm), revert_at + 999_999));

        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn skips_windows_auto_revert_when_user_manually_changed_desktop_wallpaper() {
        let applied = r"C:\Users\levi\AppData\Local\DelaTest\wallpapers\dela-1-seq-2-1700.png";
        // Exact match (case-insensitive / verbatim prefix / forward slashes) -> still Dela's temp wallpaper
        assert!(!did_user_manually_change_desktop_wallpaper(
            Some(applied),
            Some(r"\\?\c:/Users/levi/AppData/Local/DelaTest/wallpapers/dela-1-seq-2-1700.png"),
        ));
        // User manually selected a different wallpaper in Windows Settings -> MUST NOT overwrite!
        assert!(did_user_manually_change_desktop_wallpaper(
            Some(applied),
            Some(r"C:\Users\levi\Pictures\my_new_desktop.jpg"),
        ));
        // Windows 11 Settings/Photos writing TranscodedWallpaper differs from Dela's PNG -> MUST detect!
        assert!(did_user_manually_change_desktop_wallpaper(
            Some(applied),
            Some(r"C:\Users\levi\AppData\Roaming\Microsoft\Windows\Themes\TranscodedWallpaper"),
        ));
        // User switched desktop to Solid Color (empty monitor wallpaper path) -> MUST detect!
        assert!(did_user_manually_change_desktop_wallpaper_for_paths(
            Some(applied),
            &[None],
        ));
        // Multi-monitor: user changed only Monitor 2 while Monitor 1 still shows Dela -> MUST detect!
        assert!(did_user_manually_change_desktop_wallpaper_for_paths(
            Some(applied),
            &[
                Some(applied.to_string()),
                Some(r"C:\Users\levi\Pictures\monitor2_custom.png".to_string()),
            ],
        ));
        // Missing expected path or OS query error (empty observed list) -> fail-safe to normal revert
        assert!(!did_user_manually_change_desktop_wallpaper(None, Some(r"C:\Users\levi\Pictures\a.jpg")));
        assert!(!did_user_manually_change_desktop_wallpaper(Some(applied), None));
        assert!(!did_user_manually_change_desktop_wallpaper_for_paths(Some(applied), &[]));
    }

    #[test]
    fn debug_build_isolates_default_data_dir_away_from_production_dela() {
        #[cfg(debug_assertions)]
        {
            if std::env::var_os("DELA_TEST_DATA_DIR").is_none() {
                let dir = app_data_dir();
                let leaf = dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                assert_eq!(leaf, "DelaTest");
            }
        }
    }
}
