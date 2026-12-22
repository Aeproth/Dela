use std::path::Path;
use std::process::Command;

use crate::config::WallpaperFit;
use crate::platform::{ApplyWallpaperResult, MonitorInfo};

/// macOS desktop wallpaper integration via System Events / NSWorkspace bridge.
/// Note: Apple does not expose a public API for setting a separate Lock Screen wallpaper.
/// Requires macOS + Xcode to compile and verify at runtime.
pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    Ok(vec![MonitorInfo {
        id: "main".into(),
        name: "Primary macOS Display".into(),
        width: 2560,
        height: 1600,
        x: 0,
        y: 0,
        is_primary: true,
    }])
}

pub fn get_current_wallpaper() -> Result<Option<String>, String> {
    let out = Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to get picture of current desktop",
        ])
        .output()
        .map_err(|e| format!("osascript failed: {e}"))?;
    if !out.status.success() {
        return Ok(None);
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(if s.is_empty() { None } else { Some(s) })
}

pub fn apply_wallpaper_file(
    image_path: &Path,
    monitor_id: Option<&str>,
    fit: WallpaperFit,
) -> Result<ApplyWallpaperResult, String> {
    let previous = get_current_wallpaper().ok().flatten();
    let path_str = image_path.to_string_lossy().replace('"', "\\\"");
    let script = format!(
        "tell application \"System Events\" to tell every desktop to set picture to \"{}\"",
        path_str
    );
    let status = Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| format!("Failed invoking osascript: {e}"))?;

    if !status.success() {
        return Err("macOS System Events failed to apply desktop wallpaper".into());
    }

    Ok(ApplyWallpaperResult {
        applied: true,
        path: image_path.to_string_lossy().to_string(),
        monitor_id: monitor_id.map(str::to_string),
        fit,
        method: "macOS System Events / NSWorkspace Desktop Picture".into(),
        previous_wallpaper_path: previous,
    })
}

pub fn show_notification(
    title: &str,
    body: &str,
    _hero_image_path: Option<&Path>,
) -> Result<String, String> {
    let escaped_title = title.replace('"', "\\\"");
    let escaped_body = body.replace('"', "\\\"");
    let script = format!(
        "display notification \"{}\" with title \"{}\"",
        escaped_body, escaped_title
    );
    let status = Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| format!("Failed showing macOS notification: {e}"))?;
    if !status.success() {
        return Err("macOS notification command failed".into());
    }
    Ok("macOS Notification Center (osascript)".into())
}

pub fn set_autostart(_enabled: bool) -> Result<bool, String> {
    Err("macOS LaunchAgent autostart requires macOS bundle verification".into())
}

pub fn get_autostart_enabled() -> Result<bool, String> {
    Ok(false)
}
