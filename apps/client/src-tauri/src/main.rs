#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::time::Duration;

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Optional explicit data-dir override (used by --sync-agent so test and production remain isolated)
    if let Some(pos) = args.iter().position(|a| a == "--data-dir") {
        if let Some(dir_arg) = args.get(pos + 1) {
            let trimmed = dir_arg.trim();
            if !trimmed.is_empty() {
                dela_lib::config::set_app_data_dir(PathBuf::from(trimmed));
            }
        }
    }

    // Independent headless Windows background sync agent (zero WebView2, zero visible window).
    // Survives main window close, app exit, network drops, and Windows startup.
    #[cfg(target_os = "windows")]
    if args.iter().any(|a| a == "--sync-agent") {
        if let Err(err) = dela_lib::windows_agent::run_sync_agent_forever() {
            eprintln!("Dela sync agent error: {err}");
            std::process::exit(1);
        }
        return;
    }

    // Non-interactive CLI helper flag for real-device Windows verification & scripting:
    //   dela-desktop.exe --apply-wallpaper <path-to-png> [fill|fit|stretch|tile|center|span] [monitorId]
    if let Some(pos) = args.iter().position(|a| a == "--apply-wallpaper") {
        if let Some(path_arg) = args.get(pos + 1) {
            let fit = match args.get(pos + 2).map(|s| s.as_str()) {
                Some("fit") => dela_lib::config::WallpaperFit::Fit,
                Some("stretch") => dela_lib::config::WallpaperFit::Stretch,
                Some("tile") => dela_lib::config::WallpaperFit::Tile,
                Some("center") => dela_lib::config::WallpaperFit::Center,
                Some("span") => dela_lib::config::WallpaperFit::Span,
                _ => dela_lib::config::WallpaperFit::Fill,
            };
            let monitor_id = args.get(pos + 3).map(|s| s.as_str()).filter(|s| !s.is_empty());
            match dela_lib::platform::apply_wallpaper_file(
                &PathBuf::from(path_arg),
                monitor_id,
                fit,
            ) {
                Ok(res) => {
                    println!("{}", serde_json::to_string(&res).unwrap_or_default());
                    return;
                }
                Err(err) => {
                    eprintln!("ERROR: {err}");
                    std::process::exit(1);
                }
            }
        }
    }

    //   dela-desktop.exe --get-monitor-wallpaper <monitorId>
    #[cfg(target_os = "windows")]
    if let Some(pos) = args.iter().position(|a| a == "--get-monitor-wallpaper") {
        if let Some(mid) = args.get(pos + 1) {
            match dela_lib::platform::windows::get_monitor_wallpaper(mid) {
                Ok(Some(path)) => println!("{path}"),
                Ok(None) => println!(""),
                Err(err) => {
                    eprintln!("ERROR: {err}");
                    std::process::exit(1);
                }
            }
            return;
        }
    }

    //   dela-desktop.exe --get-wallpaper
    if args.iter().any(|a| a == "--get-wallpaper") {
        match dela_lib::platform::get_current_wallpaper() {
            Ok(Some(path)) => println!("{path}"),
            Ok(None) => println!(""),
            Err(err) => {
                eprintln!("ERROR: {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    //   dela-desktop.exe --list-monitors
    if args.iter().any(|a| a == "--list-monitors") {
        match dela_lib::platform::list_monitors() {
            Ok(list) => {
                println!("{}", serde_json::to_string(&list).unwrap_or_default());
                return;
            }
            Err(err) => {
                eprintln!("ERROR: {err}");
                std::process::exit(1);
            }
        }
    }

    //   dela-desktop.exe --notify <title> <body> [dedup_key]
    if let Some(pos) = args.iter().position(|a| a == "--notify") {
        let title = args.get(pos + 1).map(|s| s.as_str()).unwrap_or("Dela");
        let body = args.get(pos + 2).map(|s| s.as_str()).unwrap_or("Notification");
        let dedup = args.get(pos + 3).map(|s| s.as_str());
        let mgr = dela_lib::platform::notifications::NotificationManager::new(
            Duration::from_secs(60),
        );
        match mgr.notify(title, body, dedup, None, true) {
            Ok(res) => {
                println!("{}", serde_json::to_string(&res).unwrap_or_default());
                return;
            }
            Err(err) => {
                eprintln!("ERROR: {err}");
                std::process::exit(1);
            }
        }
    }

    dela_lib::run();
}
