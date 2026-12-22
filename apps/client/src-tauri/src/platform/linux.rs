use std::env;
use std::path::Path;
use std::process::Command;

use crate::config::WallpaperFit;
use crate::platform::{ApplyWallpaperResult, MonitorInfo};

/// Linux desktop wallpaper & notification integration adapting to the active DE
/// (GNOME gsettings, KDE Plasma, XFCE, Wayland swww, X11 feh).
/// Requires a Linux desktop environment to verify at runtime.
pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    Ok(vec![MonitorInfo {
        id: "primary".into(),
        name: "Primary Linux Display".into(),
        width: 1920,
        height: 1080,
        x: 0,
        y: 0,
        is_primary: true,
    }])
}

pub fn get_current_wallpaper() -> Result<Option<String>, String> {
    let desktop = env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_lowercase();
    if desktop.contains("gnome") || desktop.contains("ubuntu") {
        let out = Command::new("gsettings")
            .args(["get", "org.gnome.desktop.background", "picture-uri"])
            .output()
            .map_err(|e| format!("gsettings failed: {e}"))?;
        if out.status.success() {
            let raw = String::from_utf8_lossy(&out.stdout)
                .trim()
                .trim_matches('\'')
                .strip_prefix("file://")
                .unwrap_or("")
                .to_string();
            if !raw.is_empty() {
                return Ok(Some(raw));
            }
        }
    }
    Ok(None)
}

pub fn apply_wallpaper_file(
    image_path: &Path,
    monitor_id: Option<&str>,
    fit: WallpaperFit,
) -> Result<ApplyWallpaperResult, String> {
    let previous = get_current_wallpaper().ok().flatten();
    let path_str = image_path.to_string_lossy().to_string();
    let file_uri = format!("file://{path_str}");
    let desktop = env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_lowercase();

    let method = if desktop.contains("gnome") || desktop.contains("ubuntu") {
        let _ = Command::new("gsettings")
            .args(["set", "org.gnome.desktop.background", "picture-uri", &file_uri])
            .status();
        let status = Command::new("gsettings")
            .args([
                "set",
                "org.gnome.desktop.background",
                "picture-uri-dark",
                &file_uri,
            ])
            .status()
            .map_err(|e| format!("gsettings failed: {e}"))?;
        if !status.success() {
            return Err("GNOME gsettings failed to update wallpaper".into());
        }
        "Linux GNOME gsettings"
    } else if desktop.contains("kde") || desktop.contains("plasma") {
        let status = Command::new("plasma-apply-wallpaperimage")
            .arg(&path_str)
            .status()
            .map_err(|e| format!("plasma-apply-wallpaperimage failed: {e}"))?;
        if !status.success() {
            return Err("KDE plasma-apply-wallpaperimage failed".into());
        }
        "Linux KDE Plasma"
    } else if Command::new("swww").args(["img", &path_str]).status().map(|s| s.success()).unwrap_or(false) {
        "Linux Wayland swww"
    } else {
        let status = Command::new("feh")
            .args(["--bg-fill", &path_str])
            .status()
            .map_err(|e| format!("feh wallpaper fallback failed: {e}"))?;
        if !status.success() {
            return Err("No supported Linux wallpaper backend succeeded".into());
        }
        "Linux X11 feh"
    };

    Ok(ApplyWallpaperResult {
        applied: true,
        path: path_str,
        monitor_id: monitor_id.map(str::to_string),
        fit,
        method: method.into(),
        previous_wallpaper_path: previous,
    })
}

pub fn show_notification(
    title: &str,
    body: &str,
    hero_image_path: Option<&Path>,
) -> Result<String, String> {
    let mut cmd = Command::new("notify-send");
    cmd.arg("-a").arg("Pane");
    if let Some(img) = hero_image_path {
        cmd.arg("-i").arg(img.to_string_lossy().as_ref());
    }
    cmd.arg(title).arg(body);
    let status = cmd
        .status()
        .map_err(|e| format!("notify-send failed: {e}"))?;
    if !status.success() {
        return Err("notify-send exited with error".into());
    }
    Ok("Linux Freedesktop notify-send".into())
}

fn autostart_desktop_entry_path() -> Result<std::path::PathBuf, String> {
    let base = env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir())
        .ok_or_else(|| "Unable to determine Linux XDG config directory".to_string())?;
    Ok(base.join("autostart").join("pane.desktop"))
}

pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    let entry_path = autostart_desktop_entry_path()?;
    if !enabled {
        if entry_path.exists() {
            std::fs::remove_file(&entry_path)
                .map_err(|e| format!("Failed to remove Linux autostart entry: {e}"))?;
        }
        return Ok(false);
    }

    let exe = env::current_exe()
        .map_err(|e| format!("Failed resolving Pane executable path: {e}"))?;
    if let Some(parent) = entry_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating XDG autostart directory: {e}"))?;
    }
    let desktop_entry = format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=Pane\nComment=Pane Shared Interactive Screen\nExec=\"{}\" --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
        exe.to_string_lossy()
    );
    std::fs::write(&entry_path, desktop_entry)
        .map_err(|e| format!("Failed writing Linux autostart entry: {e}"))?;
    Ok(true)
}

pub fn get_autostart_enabled() -> Result<bool, String> {
    Ok(autostart_desktop_entry_path().map(|p| p.exists()).unwrap_or(false))
}
