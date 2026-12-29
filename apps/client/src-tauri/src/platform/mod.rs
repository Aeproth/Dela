use serde::Serialize;
use std::path::Path;

use crate::config::WallpaperFit;

pub mod notifications;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "linux")]
pub mod linux;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub runtime: &'static str,
    pub os: &'static str,
    pub app_version: &'static str,
    pub can_set_desktop_wallpaper: bool,
    pub can_set_home_wallpaper: bool,
    pub can_set_lock_wallpaper: bool,
    pub can_show_native_notifications: bool,
    pub can_show_system_tray: bool,
    pub can_provide_widgets: bool,
    pub can_use_native_camera: bool,
    pub can_save_to_gallery: bool,
    pub wallpaper_limitation_note: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub width: i32,
    pub height: i32,
    pub x: i32,
    pub y: i32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplyWallpaperResult {
    pub applied: bool,
    pub path: String,
    pub monitor_id: Option<String>,
    pub fit: WallpaperFit,
    pub method: String,
    pub previous_wallpaper_path: Option<String>,
}

pub fn build_platform_capabilities() -> PlatformCapabilities {
    #[cfg(target_os = "windows")]
    {
        PlatformCapabilities {
            runtime: "tauri-native",
            os: "windows",
            app_version: env!("CARGO_PKG_VERSION"),
            can_set_desktop_wallpaper: true,
            can_set_home_wallpaper: false,
            can_set_lock_wallpaper: false,
            can_show_native_notifications: true,
            can_show_system_tray: true,
            can_provide_widgets: true,
            can_use_native_camera: true,
            can_save_to_gallery: true,
            wallpaper_limitation_note: Some(
                "Windows natively supports desktop wallpaper updates across single or multiple monitors (IDesktopWallpaper COM / SystemParametersInfoW), System Tray background sync, native Toast Notifications, and floating desktop Sticky Notes. Programmatic Lock Screen changes require a packaged MSIX identity.",
            ),
        }
    }

    #[cfg(target_os = "macos")]
    {
        PlatformCapabilities {
            runtime: "tauri-native",
            os: "macos",
            app_version: env!("CARGO_PKG_VERSION"),
            can_set_desktop_wallpaper: true,
            can_set_home_wallpaper: false,
            can_set_lock_wallpaper: false,
            can_show_native_notifications: true,
            can_show_system_tray: true,
            can_provide_widgets: true,
            can_use_native_camera: true,
            can_save_to_gallery: true,
            wallpaper_limitation_note: Some(
                "macOS supports Desktop wallpaper via NSWorkspace/AppKit. Apple does not expose a public API to set a separate Lock Screen wallpaper.",
            ),
        }
    }

    #[cfg(target_os = "linux")]
    {
        PlatformCapabilities {
            runtime: "tauri-native",
            os: "linux",
            app_version: env!("CARGO_PKG_VERSION"),
            can_set_desktop_wallpaper: true,
            can_set_home_wallpaper: false,
            can_set_lock_wallpaper: false,
            can_show_native_notifications: true,
            can_show_system_tray: true,
            can_provide_widgets: false,
            can_use_native_camera: true,
            can_save_to_gallery: true,
            wallpaper_limitation_note: Some(
                "Linux desktop wallpaper support adapts to the active desktop environment (GNOME gsettings, KDE Plasma, XFCE, Wayland swww/swaybg, X11 feh).",
            ),
        }
    }

    #[cfg(target_os = "android")]
    {
        PlatformCapabilities {
            runtime: "tauri-native",
            os: "android",
            app_version: env!("CARGO_PKG_VERSION"),
            can_set_desktop_wallpaper: false,
            can_set_home_wallpaper: true,
            can_set_lock_wallpaper: true,
            can_show_native_notifications: true,
            can_show_system_tray: false,
            can_provide_widgets: true,
            can_use_native_camera: true,
            can_save_to_gallery: true,
            wallpaper_limitation_note: Some(
                "Android supports Home and Lock Screen wallpapers via WallpaperManager (SET_WALLPAPER install-time permission, with no recurring OS prompts after your one-time in-app trust approval) plus a resizable Sticky Board Home Screen Widget. Background LAN updates use WorkManager and an optional Foreground Service (dataSync); aggressive OEM battery savers may delay background sync unless Dela is excluded in Battery Optimization settings.",
            ),
        }
    }

    #[cfg(target_os = "ios")]
    {
        PlatformCapabilities {
            runtime: "tauri-native",
            os: "ios",
            app_version: env!("CARGO_PKG_VERSION"),
            can_set_desktop_wallpaper: false,
            can_set_home_wallpaper: false,
            can_set_lock_wallpaper: false,
            can_show_native_notifications: true,
            can_show_system_tray: false,
            can_provide_widgets: true,
            can_use_native_camera: true,
            can_save_to_gallery: true,
            wallpaper_limitation_note: Some(
                "iOS prohibits third-party apps from changing Home or Lock Screen wallpapers programmatically. Dela uses WidgetKit widgets, Apple Shortcuts (App Intents), and rich notifications instead.",
            ),
        }
    }
}

pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    #[cfg(target_os = "windows")]
    {
        windows::list_monitors()
    }
    #[cfg(target_os = "macos")]
    {
        macos::list_monitors()
    }
    #[cfg(target_os = "linux")]
    {
        linux::list_monitors()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Ok(vec![])
    }
}

pub fn get_current_wallpaper() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        windows::get_current_wallpaper()
    }
    #[cfg(target_os = "macos")]
    {
        macos::get_current_wallpaper()
    }
    #[cfg(target_os = "linux")]
    {
        linux::get_current_wallpaper()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Ok(None)
    }
}

pub fn apply_wallpaper_file(
    image_path: &Path,
    monitor_id: Option<&str>,
    fit: WallpaperFit,
) -> Result<ApplyWallpaperResult, String> {
    #[cfg(target_os = "windows")]
    {
        windows::apply_wallpaper_file(image_path, monitor_id, fit)
    }
    #[cfg(target_os = "macos")]
    {
        macos::apply_wallpaper_file(image_path, monitor_id, fit)
    }
    #[cfg(target_os = "linux")]
    {
        linux::apply_wallpaper_file(image_path, monitor_id, fit)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (image_path, monitor_id, fit);
        Err("Desktop wallpaper API is not available on this platform".into())
    }
}

pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        windows::set_autostart(enabled)
    }
    #[cfg(target_os = "macos")]
    {
        macos::set_autostart(enabled)
    }
    #[cfg(target_os = "linux")]
    {
        linux::set_autostart(enabled)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = enabled;
        Err("Autostart is not supported on this platform".into())
    }
}

pub fn get_autostart_enabled() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        windows::get_autostart_enabled()
    }
    #[cfg(target_os = "macos")]
    {
        macos::get_autostart_enabled()
    }
    #[cfg(target_os = "linux")]
    {
        linux::get_autostart_enabled()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Ok(false)
    }
}
