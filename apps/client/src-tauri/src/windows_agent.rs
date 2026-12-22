//! Independent headless Windows background synchronization agent (`pane-desktop.exe --sync-agent`).
//!
//! Runs completely decoupled from the Tauri GUI / WebView2 process so Windows 11 desktop
//! wallpapers update automatically even when the main Pane window is closed, after app
//! restarts, after Wi-Fi/network drops, and after Windows restarts — with zero visible
//! window, single-instance protection, cross-process auth refresh locking, and strict
//! original-wallpaper backup preservation (Rules 1–10).

use std::collections::HashMap;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{
    app_data_dir, decide_temp_original_backup_plan, has_active_temp_wallpaper, load_config,
    originals_dir, save_config, should_trigger_local_revert, wallpapers_dir,
    NativeActiveTempWallpaper, OriginalBackupPlan,
};
use crate::platform::windows::show_toast_notification;
use crate::platform::{apply_wallpaper_file, get_current_wallpaper, list_monitors};
use crate::secure_store::windows_dpapi::{load_tokens_from_path, refresh_tokens_locked};
use crate::secure_store::default_token_vault_path;
use crate::surface_renderer::{
    decode_image_rgba, encode_rgba_to_png, render_surface_document_to_rgba, RgbaImage,
};
use crate::windows_http::{http_request, HttpResponse, WinHttpWebSocket, WindowsNamedMutexGuard};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const MAX_CACHED_ASSETS: usize = 60;

pub fn sync_agent_mutex_name() -> &'static str {
    #[cfg(debug_assertions)]
    {
        "Local\\PaneSyncAgentMutex_Test"
    }
    #[cfg(not(debug_assertions))]
    {
        "Local\\PaneSyncAgentMutex_Prod"
    }
}

pub fn sync_apply_mutex_name() -> &'static str {
    #[cfg(debug_assertions)]
    {
        "Local\\PaneSyncApplyMutex_Test"
    }
    #[cfg(not(debug_assertions))]
    {
        "Local\\PaneSyncApplyMutex_Prod"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PendingRevertAck {
    pub temp_wallpaper_id: String,
    pub reverted: bool,
    pub home_restored: bool,
    pub lock_restored: bool,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncAgentState {
    pub agent_pid: u32,
    pub heartbeat_epoch_ms: u64,
    pub ws_connected: bool,
    pub last_sync_at_ms: u64,
    pub last_error: Option<String>,
    #[serde(default)]
    pub applied_markers: HashMap<String, String>,
    #[serde(default)]
    pub applied_seqs: HashMap<String, u64>,
    #[serde(default)]
    pub pending_revert_ack: Option<PendingRevertAck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsSyncAgentStatus {
    pub supported: bool,
    pub running: bool,
    pub ws_connected: bool,
    pub agent_pid: u32,
    pub last_sync_at_ms: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingSyncItem {
    #[allow(dead_code)]
    grant_id: String,
    pane_id: String,
    #[serde(default)]
    pane_title: String,
    #[serde(default)]
    grantee_display_name: String,
    #[serde(default)]
    current_seq: u64,
    #[serde(default)]
    allow_wallpaper: bool,
    #[serde(default)]
    pending_updated_at: Option<String>,
    #[serde(default)]
    temp_wallpaper_id: Option<String>,
    #[serde(default)]
    temp_wallpaper_version: Option<u64>,
    #[serde(default)]
    original_asset_id: Option<String>,
    #[serde(default)]
    original_wallpaper_version: Option<u64>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn agent_state_path() -> PathBuf {
    app_data_dir().join("sync_agent_state.json")
}

fn agent_assets_dir() -> PathBuf {
    let dir = app_data_dir().join("agent_assets");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn load_agent_state() -> SyncAgentState {
    match fs::read_to_string(agent_state_path()) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => SyncAgentState::default(),
    }
}

pub fn save_agent_state(state: &SyncAgentState) {
    let path = agent_state_path();
    let tmp = path.with_extension("json.tmp");
    if let Ok(json) = serde_json::to_string_pretty(state) {
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

pub fn build_sync_marker(seq: u64, pending_updated_at: Option<&str>) -> String {
    match pending_updated_at.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ts) => format!("{seq}:{ts}"),
        None => seq.to_string(),
    }
}

pub fn is_same_send_already_applied(
    pane_id: &str,
    seq: u64,
    pending_updated_at: Option<&str>,
    state: &SyncAgentState,
) -> bool {
    let marker = build_sync_marker(seq, pending_updated_at);
    if let Some(prev_marker) = state.applied_markers.get(pane_id) {
        if prev_marker == &marker {
            return true;
        }
    }
    if pending_updated_at.map(str::trim).filter(|s| !s.is_empty()).is_none() {
        if let Some(&prev_seq) = state.applied_seqs.get(pane_id) {
            if prev_seq >= seq && seq > 0 {
                return true;
            }
        }
    }
    false
}

/// Checks via Win32 named mutex whether the single-instance background sync agent is alive.
pub fn is_sync_agent_running() -> bool {
    match WindowsNamedMutexGuard::try_acquire_single_instance(sync_agent_mutex_name()) {
        Ok(None) => true,
        Ok(Some(guard)) => {
            drop(guard);
            false
        }
        Err(_) => false,
    }
}

pub fn get_sync_agent_status() -> WindowsSyncAgentStatus {
    let running = is_sync_agent_running();
    let st = load_agent_state();
    WindowsSyncAgentStatus {
        supported: true,
        running,
        ws_connected: running && st.ws_connected,
        agent_pid: if running { st.agent_pid } else { 0 },
        last_sync_at_ms: st.last_sync_at_ms,
        last_error: st.last_error,
    }
}

/// Ensures exactly ONE detached headless `--sync-agent` process is running for this environment.
/// Returns `Ok(true)` if a new agent was launched, or `Ok(false)` if one is already running.
pub fn ensure_sync_agent_running() -> Result<bool, String> {
    if is_sync_agent_running() {
        return Ok(false);
    }
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed resolving current executable path: {e}"))?;
    let data_dir = app_data_dir();
    Command::new(exe)
        .arg("--sync-agent")
        .arg("--data-dir")
        .arg(data_dir)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn()
        .map_err(|e| format!("Failed spawning Windows background sync agent: {e}"))?;
    Ok(true)
}

fn resolve_agent_server_url() -> Option<String> {
    let cfg = load_config();
    let allow_http = cfg!(debug_assertions);
    let fallback = crate::csp::build_default_server_url().or_else(|| {
        if allow_http {
            crate::csp::default_debug_server_url()
        } else {
            None
        }
    });
    crate::csp::resolve_effective_server_origin(cfg.server_url.as_deref(), fallback, allow_http)
}

fn build_ws_url(server_url: &str, ticket: &str, device_id: &str) -> Result<String, String> {
    let base = server_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(format!("Invalid server URL scheme: {server_url}"));
    };
    let mut url = url::Url::parse(&format!("{ws_base}/ws"))
        .map_err(|e| format!("Failed building WS URL: {e}"))?;
    url.query_pairs_mut()
        .append_pair("ticket", ticket)
        .append_pair("deviceId", device_id);
    Ok(url.to_string())
}

fn agent_authed_request(
    method: &str,
    server_url: &str,
    path: &str,
    json_body: Option<&str>,
) -> Result<HttpResponse, String> {
    let vault_path = default_token_vault_path();
    let loaded = load_tokens_from_path(&vault_path);
    let tokens = loaded
        .tokens
        .ok_or_else(|| "Not authenticated (no DPAPI tokens)".to_string())?;
    let url = format!("{}{}", server_url.trim_end_matches('/'), path);
    let first = http_request(method, &url, Some(&tokens.access_token), json_body, 20_000)?;
    if first.status != 401 {
        return Ok(first);
    }

    // Serialized cross-process refresh using Local\PaneAuthRefreshMutex_* so UI + agent NEVER race!
    let refreshed = refresh_tokens_locked(
        &vault_path,
        server_url,
        Some(&tokens.access_token),
        Some(&tokens.refresh_token),
    );
    if !refreshed.refreshed {
        return Ok(first);
    }
    let next_access = refreshed
        .access_token
        .ok_or_else(|| "Refreshed token missing accessToken".to_string())?;
    http_request(method, &url, Some(&next_access), json_body, 20_000)
}

fn parse_iso_utc_epoch_ms(iso: &str) -> Option<u64> {
    // Minimal RFC3339 UTC parser: YYYY-MM-DDTHH:MM:SS(.sss)?Z
    let s = iso.trim();
    if !s.ends_with('Z') || s.len() < 20 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: i64 = s.get(5..7)?.parse().ok()?;
    let day: i64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    let ms: i64 = if s.as_bytes().get(19) == Some(&b'.') {
        let frac = &s[20..s.len() - 1];
        match frac.len() {
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            n if n >= 3 => frac[0..3].parse::<i64>().ok()?,
            _ => 0,
        }
    } else {
        0
    };
    // Howard Hinnant civil-from-days algorithm
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_since_epoch = era * 146097 + doe - 719468;
    let secs = days_since_epoch * 86400 + hour * 3600 + min * 60 + sec;
    if secs < 0 {
        return None;
    }
    Some((secs as u64) * 1000 + (ms.max(0) as u64))
}

fn is_valid_local_image(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    bytes.len() >= 16
        && (bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47])
            || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
            || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
            || bytes.starts_with(b"BM"))
}

fn detect_ext(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "jpg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else if bytes.starts_with(b"BM") {
        "bmp"
    } else {
        "png"
    }
}

fn capture_verified_windows_original(
    server_url: &str,
    original_asset_id: Option<&str>,
) -> Result<String, String> {
    if let Ok(Some(current_os_path)) = get_current_wallpaper() {
        let src = PathBuf::from(&current_os_path);
        if is_valid_local_image(&src) {
            if let Ok(bytes) = fs::read(&src) {
                let ext = detect_ext(&bytes);
                let dest = originals_dir().join(format!("original-locked-{}.{ext}", now_epoch_ms()));
                if fs::write(&dest, &bytes).is_ok() && is_valid_local_image(&dest) {
                    return Ok(dest.to_string_lossy().into_owned());
                }
            }
        }
    }

    // Fallback: download server-stored shared original wallpaper if available
    if let Some(asset_id) = original_asset_id.map(str::trim).filter(|s| !s.is_empty()) {
        let path = format!("/api/assets/{asset_id}");
        if let Ok(resp) = agent_authed_request("GET", server_url, &path, None) {
            if (200..300).contains(&resp.status) && resp.body.len() >= 16 {
                let ext = detect_ext(&resp.body);
                let dest = originals_dir().join(format!("original-server-{asset_id}.{ext}"));
                if fs::write(&dest, &resp.body).is_ok() && is_valid_local_image(&dest) {
                    return Ok(dest.to_string_lossy().into_owned());
                }
            }
        }
    }

    Err("Could not capture a verified original Windows wallpaper backup before applying temporary Pane.".into())
}

fn fetch_asset_rgba_cached(server_url: &str, asset_id: &str) -> Result<RgbaImage, String> {
    let safe_id: String = asset_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if safe_id.is_empty() {
        return Err("Invalid asset ID".into());
    }
    let cache_dir = agent_assets_dir();
    let cache_path = cache_dir.join(format!("{safe_id}.bin"));
    if let Ok(cached_bytes) = fs::read(&cache_path) {
        if let Ok(img) = decode_image_rgba(&cached_bytes) {
            return Ok(img);
        }
    }

    let resp = agent_authed_request("GET", server_url, &format!("/api/assets/{safe_id}"), None)?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("Failed fetching asset {safe_id} (HTTP {})", resp.status));
    }
    let decoded = decode_image_rgba(&resp.body)?;
    let _ = fs::write(&cache_path, &resp.body);
    prune_asset_cache(&cache_dir);
    Ok(decoded)
}

fn prune_asset_cache(cache_dir: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, SystemTime)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let modified = e.metadata().ok()?.modified().ok()?;
            Some((p, modified))
        })
        .collect();
    if files.len() <= MAX_CACHED_ASSETS {
        return;
    }
    files.sort_by_key(|(_, t)| *t);
    let to_remove = files.len() - MAX_CACHED_ASSETS;
    for (p, _) in files.into_iter().take(to_remove) {
        let _ = fs::remove_file(p);
    }
}

fn prune_old_wallpapers(pane_id: &str, keep_path: &Path) {
    let prefix = format!("pane-{pane_id}-");
    let Ok(entries) = fs::read_dir(wallpapers_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p == keep_path {
            continue;
        }
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if name.starts_with(&prefix) {
                let _ = fs::remove_file(p);
            }
        }
    }
}

fn resolve_target_dimensions(monitor_id: Option<&str>) -> (u32, u32) {
    if let Ok(monitors) = list_monitors() {
        let chosen = monitor_id
            .and_then(|id| monitors.iter().find(|m| m.id == id))
            .or_else(|| monitors.iter().find(|m| m.is_primary))
            .or_else(|| monitors.first());
        if let Some(m) = chosen {
            if m.width >= 800 && m.height >= 600 {
                return (m.width.min(3840) as u32, m.height.min(2160) as u32);
            }
        }
    }
    (1920, 1080)
}

fn flush_pending_revert_ack(server_url: &str) {
    let _guard = match WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 10_000) {
        Ok(g) => g,
        Err(_) => return,
    };
    let mut st = load_agent_state();
    let Some(ack) = st.pending_revert_ack.clone() else {
        return;
    };
    let body = serde_json::json!({
        "reverted": ack.reverted,
        "homeRestored": ack.home_restored,
        "lockRestored": ack.lock_restored,
        "errorMessage": ack.error_message,
    })
    .to_string();
    let path = format!("/api/temporary-wallpapers/{}/confirm-reverted", ack.temp_wallpaper_id);
    if let Ok(resp) = agent_authed_request("POST", server_url, &path, Some(&body)) {
        if (200..300).contains(&resp.status) || resp.status == 404 || resp.status == 409 {
            st.pending_revert_ack = None;
            save_agent_state(&st);
        }
    }
}

fn run_temp_revert_check() {
    let _guard = match WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 10_000) {
        Ok(g) => g,
        Err(_) => return,
    };
    let mut cfg = load_config();
    let now = now_epoch_ms();
    if !should_trigger_local_revert(&cfg.active_temp_wallpaper, now) {
        return;
    }
    let Some(active) = cfg.active_temp_wallpaper.clone() else {
        return;
    };
    let orig_path = active
        .original_local_path
        .clone()
        .or_else(|| cfg.original_wallpaper_path.clone());
    let fit = cfg.wallpaper_fit;
    let monitor_id = cfg.monitor_id.clone();

    let (reverted, err_msg) = match orig_path {
        Some(path_str) if PathBuf::from(&path_str).exists() => {
            match apply_wallpaper_file(&PathBuf::from(&path_str), monitor_id.as_deref(), fit) {
                Ok(_) => (true, None),
                Err(e) => (false, Some(e)),
            }
        }
        _ => (
            false,
            Some("Original desktop wallpaper backup file was missing when 24h expired.".into()),
        ),
    };

    cfg.active_temp_wallpaper = None;
    let _ = save_config(&cfg);

    let mut st = load_agent_state();
    st.pending_revert_ack = Some(PendingRevertAck {
        temp_wallpaper_id: active.id.clone(),
        reverted,
        home_restored: reverted,
        lock_restored: false,
        error_message: err_msg.clone(),
    });
    save_agent_state(&st);

    if cfg.notifications_enabled && cfg.notify_on_wallpaper_update {
        let title = if reverted {
            "Original Wallpaper Restored"
        } else {
            "Temporary Wallpaper Expired"
        };
        let body = if reverted {
            format!(
                "Your original desktop wallpaper was automatically restored after 24 hours ({}).",
                active.pane_title
            )
        } else {
            err_msg.unwrap_or_else(|| "Temporary wallpaper expired.".into())
        };
        let _ = show_toast_notification(title, &body, None);
    }

    drop(_guard);
    if let Some(server_url) = resolve_agent_server_url() {
        flush_pending_revert_ack(&server_url);
    }
}

/// Fetches pending authorized updates for this Windows device, renders any new Pane surface
/// natively (no WebView2), preserves original wallpaper backups (Rules 1–10), applies the
/// wallpaper via Win32, and confirms delivery via `/sync-ack`.
pub fn sync_pending_surfaces_once(server_url: &str, device_id: &str) -> Result<usize, String> {
    let _apply_lock = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 30_000)?;

    // Flush any queued offline revert confirmation first
    drop(_apply_lock);
    flush_pending_revert_ack(server_url);
    let _apply_lock = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 30_000)?;

    let pending_path = format!("/api/devices/{device_id}/pending-sync");
    let resp = agent_authed_request("GET", server_url, &pending_path, None)?;
    if resp.status == 401 {
        return Err("Authentication expired".into());
    }
    if !(200..300).contains(&resp.status) {
        return Err(format!("pending-sync failed (HTTP {})", resp.status));
    }

    let root: Value =
        serde_json::from_slice(&resp.body).map_err(|e| format!("Malformed pending-sync JSON: {e}"))?;
    let items: Vec<PendingSyncItem> = root
        .get("pending")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    let mut st = load_agent_state();
    st.agent_pid = std::process::id();
    st.heartbeat_epoch_ms = now_epoch_ms();
    st.last_sync_at_ms = st.heartbeat_epoch_ms;

    let mut applied_count = 0usize;
    let mut wallpaper_applied_this_run = false;

    for item in items {
        if !item.allow_wallpaper {
            continue;
        }
        let marker = build_sync_marker(item.current_seq, item.pending_updated_at.as_deref());

        // Deduplication: if this exact send was already applied locally, confirm ack without re-applying!
        if is_same_send_already_applied(
            &item.pane_id,
            item.current_seq,
            item.pending_updated_at.as_deref(),
            &st,
        ) {
            let ack = serde_json::json!({
                "paneId": item.pane_id,
                "appliedSeq": item.current_seq,
                "status": "synced",
                "syncMarker": item.pending_updated_at,
                "tempWallpaperId": item.temp_wallpaper_id,
                "homeApplied": true,
                "lockApplied": false,
            })
            .to_string();
            let _ = agent_authed_request(
                "POST",
                server_url,
                &format!("/api/devices/{device_id}/sync-ack"),
                Some(&ack),
            );
            continue;
        }

        // If a newer wallpaper already applied earlier in this batch, acknowledge superseded older items
        if wallpaper_applied_this_run {
            st.applied_markers.insert(item.pane_id.clone(), marker);
            st.applied_seqs.insert(item.pane_id.clone(), item.current_seq);
            let ack = serde_json::json!({
                "paneId": item.pane_id,
                "appliedSeq": item.current_seq,
                "status": "synced",
                "syncMarker": item.pending_updated_at,
            })
            .to_string();
            let _ = agent_authed_request(
                "POST",
                server_url,
                &format!("/api/devices/{device_id}/sync-ack"),
                Some(&ack),
            );
            continue;
        }

        // 1. Fetch canonical SurfaceRenderDocument
        let surf_path = format!("/api/panes/{}/surface?target=desktop_wallpaper", item.pane_id);
        let surf_resp = agent_authed_request("GET", server_url, &surf_path, None)?;
        if !(200..300).contains(&surf_resp.status) {
            continue;
        }
        let doc: Value = serde_json::from_slice(&surf_resp.body)
            .map_err(|e| format!("Malformed surface JSON: {e}"))?;
        let doc_seq = doc
            .get("seq")
            .and_then(|v| v.as_u64())
            .unwrap_or(item.current_seq)
            .max(item.current_seq);

        // 2. Enforce Original Wallpaper Backup Rules 1–10 BEFORE touching Windows wallpaper
        let mut cfg = load_config();
        let is_temp = item
            .temp_wallpaper_id
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_active_temp = has_active_temp_wallpaper(&cfg);
        let locked_path = cfg
            .active_temp_wallpaper
            .as_ref()
            .and_then(|t| t.original_local_path.clone())
            .or_else(|| cfg.original_wallpaper_path.clone());
        let locked_valid = locked_path
            .as_deref()
            .map(|p| is_valid_local_image(Path::new(p)))
            .unwrap_or(false);

        let mut verified_original_path = locked_path.clone();
        if is_temp {
            match decide_temp_original_backup_plan(has_active_temp, locked_valid) {
                OriginalBackupPlan::ReuseLockedOriginal => {
                    // Rules 2, 3, 4: keep locked original untouched!
                }
                OriginalBackupPlan::CaptureFreshSystemOriginal => {
                    match capture_verified_windows_original(
                        server_url,
                        item.original_asset_id.as_deref(),
                    ) {
                        Ok(captured) => {
                            cfg.original_wallpaper_path = Some(captured.clone());
                            verified_original_path = Some(captured);
                            let _ = save_config(&cfg);
                        }
                        Err(err_msg) => {
                            let err_ack = serde_json::json!({
                                "paneId": item.pane_id,
                                "appliedSeq": st.applied_seqs.get(&item.pane_id).copied().unwrap_or(0),
                                "status": "error",
                                "errorMessage": err_msg,
                                "tempWallpaperId": item.temp_wallpaper_id,
                                "homeApplied": false,
                                "lockApplied": false,
                            })
                            .to_string();
                            let _ = agent_authed_request(
                                "POST",
                                server_url,
                                &format!("/api/devices/{device_id}/sync-ack"),
                                Some(&err_ack),
                            );
                            st.last_error = Some(err_msg);
                            continue;
                        }
                    }
                }
                OriginalBackupPlan::AbortMissingLockedOriginal => {
                    let err_msg = "Refused temporary wallpaper apply: locked original backup is missing (Rule 8).".to_string();
                    let err_ack = serde_json::json!({
                        "paneId": item.pane_id,
                        "appliedSeq": st.applied_seqs.get(&item.pane_id).copied().unwrap_or(0),
                        "status": "error",
                        "errorMessage": err_msg,
                        "tempWallpaperId": item.temp_wallpaper_id,
                        "homeApplied": false,
                        "lockApplied": false,
                    })
                    .to_string();
                    let _ = agent_authed_request(
                        "POST",
                        server_url,
                        &format!("/api/devices/{device_id}/sync-ack"),
                        Some(&err_ack),
                    );
                    st.last_error = Some(err_msg);
                    continue;
                }
            }
        } else if !has_active_temp && !locked_valid {
            // Permanent friend Pane with no original saved yet: capture real Windows wallpaper ONCE
            // so Settings -> Restore can always return to it!
            if let Ok(captured) = capture_verified_windows_original(server_url, None) {
                cfg.original_wallpaper_path = Some(captured);
                let _ = save_config(&cfg);
            }
        }

        // 3. Download referenced assets cleanly (with local cache)
        let mut assets: HashMap<String, RgbaImage> = HashMap::new();
        if let Some(ids) = doc.get("referencedAssetIds").and_then(|v| v.as_array()) {
            for id_val in ids {
                if let Some(aid) = id_val.as_str() {
                    if !assets.contains_key(aid) {
                        if let Ok(img) = fetch_asset_rgba_cached(server_url, aid) {
                            assets.insert(aid.to_string(), img);
                        }
                    }
                }
            }
        }
        if let Some(bg_aid) = doc
            .get("background")
            .and_then(|b| b.get("assetId"))
            .and_then(|v| v.as_str())
        {
            if !assets.contains_key(bg_aid) {
                if let Ok(img) = fetch_asset_rgba_cached(server_url, bg_aid) {
                    assets.insert(bg_aid.to_string(), img);
                }
            }
        }

        // 4. Render monitor-sized PNG natively (zero WebView2!)
        let (target_w, target_h) = resolve_target_dimensions(cfg.monitor_id.as_deref());
        let rendered = render_surface_document_to_rgba(&doc, &assets, target_w, target_h);
        let safe_pane: String = item
            .pane_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        let png_path = wallpapers_dir().join(format!(
            "pane-{safe_pane}-seq-{doc_seq}-{}.png",
            now_epoch_ms()
        ));
        encode_rgba_to_png(&rendered, &png_path)?;
        prune_old_wallpapers(&safe_pane, &png_path);

        // 5. Apply desktop wallpaper via Win32 IDesktopWallpaper / SystemParametersInfoW
        let apply_res =
            apply_wallpaper_file(&png_path, cfg.monitor_id.as_deref(), cfg.wallpaper_fit)?;
        if !apply_res.applied {
            continue;
        }

        wallpaper_applied_this_run = true;
        applied_count += 1;

        cfg.last_applied_wallpaper_path = Some(apply_res.path.clone());
        let _ = save_config(&cfg);

        st.applied_markers.insert(item.pane_id.clone(), marker);
        st.applied_seqs.insert(item.pane_id.clone(), doc_seq);
        st.last_error = None;
        save_agent_state(&st);

        // 6. Confirm delivery to server via `/sync-ack`
        let mut ack_obj = serde_json::json!({
            "paneId": item.pane_id,
            "appliedSeq": doc_seq,
            "status": "synced",
        });
        if let Some(ref ts) = item.pending_updated_at {
            ack_obj["syncMarker"] = Value::String(ts.clone());
        }
        if let Some(ref tid) = item.temp_wallpaper_id {
            ack_obj["tempWallpaperId"] = Value::String(tid.clone());
            ack_obj["homeApplied"] = Value::Bool(true);
            ack_obj["lockApplied"] = Value::Bool(false);
        }
        let ack_resp = agent_authed_request(
            "POST",
            server_url,
            &format!("/api/devices/{device_id}/sync-ack"),
            Some(&ack_obj.to_string()),
        );

        // 7. Persist authoritative 24-hour revert deadline for temporary Panes
        if let Some(ref tid) = item.temp_wallpaper_id {
            let mut revert_ms = now_epoch_ms() + 86_400_000;
            let mut orig_asset = item.original_asset_id.clone();
            let mut orig_ver = item.original_wallpaper_version.unwrap_or(0);
            let mut temp_ver = item.temp_wallpaper_version.unwrap_or(1);
            if let Ok(ref ar) = ack_resp {
                if (200..300).contains(&ar.status) {
                    if let Ok(parsed) = serde_json::from_slice::<Value>(&ar.body) {
                        if let Some(tw) = parsed.get("temporaryWallpaper") {
                            if let Some(iso) = tw.get("revertAt").and_then(|v| v.as_str()) {
                                if let Some(ms) = parse_iso_utc_epoch_ms(iso) {
                                    revert_ms = ms;
                                }
                            }
                            if let Some(v) = tw.get("version").and_then(|v| v.as_u64()) {
                                temp_ver = v;
                            }
                            if let Some(oa) = tw.get("originalAssetId").and_then(|v| v.as_str()) {
                                orig_asset = Some(oa.to_string());
                            }
                            if let Some(ov) =
                                tw.get("originalWallpaperVersion").and_then(|v| v.as_u64())
                            {
                                orig_ver = ov;
                            }
                        }
                    }
                }
            }
            let mut cfg_latest = load_config();
            cfg_latest.active_temp_wallpaper = Some(NativeActiveTempWallpaper {
                id: tid.clone(),
                version: temp_ver,
                pane_id: item.pane_id.clone(),
                pane_title: if item.pane_title.is_empty() {
                    "Shared Pane".into()
                } else {
                    item.pane_title.clone()
                },
                sender_display_name: if item.grantee_display_name.is_empty() {
                    "Friend".into()
                } else {
                    item.grantee_display_name.clone()
                },
                revert_at_epoch_ms: revert_ms,
                original_local_path: verified_original_path.clone(),
                original_asset_id: orig_asset,
                original_wallpaper_version: orig_ver,
                kept_permanent: false,
            });
            let _ = save_config(&cfg_latest);
        }

        // 8. Native WinRT Toast notification
        if cfg.notifications_enabled && cfg.notify_on_wallpaper_update {
            let sender = if item.grantee_display_name.is_empty() {
                "A friend"
            } else {
                item.grantee_display_name.as_str()
            };
            let title = format!("{sender} updated your wallpaper");
            let body = if is_temp {
                "Your original wallpaper will restore automatically in 24 hours."
            } else {
                "Your desktop wallpaper has been updated."
            };
            let _ = show_toast_notification(&title, body, Some(&png_path));
        }
    }

    save_agent_state(&st);
    Ok(applied_count)
}

fn handle_ws_message(text: &str, server_url: &str, device_id: &str) {
    let Ok(msg) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match msg_type {
        "device_surface_update" => {
            let _ = sync_pending_surfaces_once(server_url, device_id);
        }
        "connected" | "device_bound" => {
            let has_pending = msg
                .get("hasPendingSync")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if has_pending {
                let _ = sync_pending_surfaces_once(server_url, device_id);
            }
        }
        "temp_wallpaper_updated" => {
            if let Some(tw) = msg.get("temporaryWallpaper") {
                let status = tw.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let tid = tw.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if matches!(status, "kept_permanent" | "reverted" | "superseded" | "declined")
                    && !tid.is_empty()
                {
                    if let Ok(_lock) = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 5_000)
                    {
                        let mut cfg = load_config();
                        if cfg
                            .active_temp_wallpaper
                            .as_ref()
                            .map(|a| a.id.as_str())
                            == Some(tid)
                        {
                            cfg.active_temp_wallpaper = None;
                            let _ = save_config(&cfg);
                        }
                    }
                }
            }
        }
        "sticky_note_received" => {
            let cfg = load_config();
            if cfg.notifications_enabled && cfg.notify_on_sticky_note {
                if let Some(note) = msg.get("note") {
                    let sender = note
                        .get("sender")
                        .and_then(|s| s.get("displayName"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Friend");
                    let body = note
                        .get("textContent")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("Sent you a sticky note");
                    let _ = show_toast_notification(&format!("Sticky Note from {sender}"), body, None);
                }
            }
        }
        "pong" => {
            let mut st = load_agent_state();
            st.heartbeat_epoch_ms = now_epoch_ms();
            save_agent_state(&st);
        }
        _ => {}
    }
}

/// Entry point for `pane-desktop.exe --sync-agent`.
/// Runs indefinitely as a lightweight, single-instance headless background process.
pub fn run_sync_agent_forever() -> Result<(), String> {
    let Some(_instance_guard) =
        WindowsNamedMutexGuard::try_acquire_single_instance(sync_agent_mutex_name())?
    else {
        // Another sync agent instance for this environment is already active -> exit cleanly
        return Ok(());
    };

    // Spawn independent 24-hour temporary wallpaper revert watchdog thread (runs even offline)
    thread::spawn(|| loop {
        run_temp_revert_check();
        thread::sleep(Duration::from_secs(20));
    });

    let mut backoff_secs: u64 = 1;

    loop {
        let cfg = load_config();
        let server_url = resolve_agent_server_url();
        let device_id = cfg.device_id.clone().filter(|s| !s.trim().is_empty());
        let tokens_loaded = load_tokens_from_path(&default_token_vault_path());

        let (Some(srv), Some(dev_id), Some(_tokens)) =
            (server_url, device_id, tokens_loaded.tokens)
        else {
            // Logged out or waiting for initial device registration: stay idle cleanly
            let mut st = load_agent_state();
            st.agent_pid = std::process::id();
            st.heartbeat_epoch_ms = now_epoch_ms();
            st.ws_connected = false;
            save_agent_state(&st);
            thread::sleep(Duration::from_secs(3));
            backoff_secs = 1;
            continue;
        };

        // 1. Immediate catch-up sync before/upon connecting WebSocket
        let _ = sync_pending_surfaces_once(&srv, &dev_id);

        // 2. Request single-use authenticated WebSocket ticket
        let ticket_body = serde_json::json!({ "deviceId": dev_id }).to_string();
        let ticket_res = agent_authed_request("POST", &srv, "/api/auth/ws-ticket", Some(&ticket_body));
        let ticket = match ticket_res {
            Ok(resp) if (200..300).contains(&resp.status) => serde_json::from_slice::<Value>(&resp.body)
                .ok()
                .and_then(|v| v.get("ticket").and_then(|t| t.as_str()).map(|s| s.to_string())),
            Ok(resp) => {
                let mut st = load_agent_state();
                st.ws_connected = false;
                st.last_error = Some(format!("WS ticket failed (HTTP {})", resp.status));
                save_agent_state(&st);
                None
            }
            Err(err) => {
                let mut st = load_agent_state();
                st.ws_connected = false;
                st.last_error = Some(err);
                save_agent_state(&st);
                None
            }
        };

        let Some(ticket_str) = ticket else {
            thread::sleep(Duration::from_secs(backoff_secs));
            backoff_secs = (backoff_secs * 2).min(15);
            continue;
        };

        let ws_url = match build_ws_url(&srv, &ticket_str, &dev_id) {
            Ok(u) => u,
            Err(err) => {
                let mut st = load_agent_state();
                st.last_error = Some(err);
                save_agent_state(&st);
                thread::sleep(Duration::from_secs(backoff_secs));
                backoff_secs = (backoff_secs * 2).min(15);
                continue;
            }
        };

        // 3. Connect persistent WinHTTP WebSocket
        match WinHttpWebSocket::connect(&ws_url, 12_000) {
            Ok(ws_raw) => {
                backoff_secs = 1;
                let ws = Arc::new(ws_raw);
                let _ = ws.send_text(
                    &serde_json::json!({ "type": "bind_device", "deviceId": dev_id }).to_string(),
                );

                {
                    let mut st = load_agent_state();
                    st.agent_pid = std::process::id();
                    st.heartbeat_epoch_ms = now_epoch_ms();
                    st.ws_connected = true;
                    st.last_error = None;
                    save_agent_state(&st);
                }

                // 4. Spawn 20-second ping heartbeat + logout watcher thread
                let stop_flag = Arc::new(AtomicBool::new(false));
                let ping_stop = Arc::clone(&stop_flag);
                let ping_ws = Arc::clone(&ws);
                let ping_thread = thread::spawn(move || {
                    let mut elapsed_s = 0u64;
                    while !ping_stop.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_secs(1));
                        if ping_stop.load(Ordering::Relaxed) {
                            break;
                        }
                        elapsed_s += 1;
                        // If user signed out, close socket cleanly right away
                        if elapsed_s % 5 == 0
                            && load_tokens_from_path(&default_token_vault_path())
                                .tokens
                                .is_none()
                        {
                            ping_ws.close();
                            break;
                        }
                        if elapsed_s % 20 == 0 {
                            if ping_ws.send_text(r#"{"type":"ping"}"#).is_err() {
                                ping_ws.close();
                                break;
                            }
                        }
                    }
                });

                // 5. Block on WebSocket frames until clean close or network drop
                loop {
                    match ws.receive_text() {
                        Ok(Some(text)) => {
                            handle_ws_message(&text, &srv, &dev_id);
                        }
                        Ok(None) => break,
                        Err(err) => {
                            let mut st = load_agent_state();
                            st.last_error = Some(err);
                            save_agent_state(&st);
                            break;
                        }
                    }
                }

                stop_flag.store(true, Ordering::Relaxed);
                ws.close();
                let _ = ping_thread.join();

                let mut st = load_agent_state();
                st.ws_connected = false;
                save_agent_state(&st);
            }
            Err(err) => {
                let mut st = load_agent_state();
                st.ws_connected = false;
                st.last_error = Some(err);
                save_agent_state(&st);
            }
        }

        // Exponential reconnect backoff (1s -> 2s -> 4s -> 8s -> 15s)
        thread::sleep(Duration::from_secs(backoff_secs));
        backoff_secs = (backoff_secs * 2).min(15);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_deduplicates_sync_markers_preventing_duplicate_wallpaper_applies() {
        let mut st = SyncAgentState::default();
        assert!(!is_same_send_already_applied(
            "pane-1",
            4,
            Some("2026-12-07T18:00:00.000Z"),
            &st
        ));

        let marker = build_sync_marker(4, Some("2026-12-07T18:00:00.000Z"));
        st.applied_markers.insert("pane-1".into(), marker);
        st.applied_seqs.insert("pane-1".into(), 4);

        // Exact same send MUST be deduplicated
        assert!(is_same_send_already_applied(
            "pane-1",
            4,
            Some("2026-12-07T18:00:00.000Z"),
            &st
        ));

        // Re-sending same seq with a newer timestamp MUST NOT be skipped!
        assert!(!is_same_send_already_applied(
            "pane-1",
            4,
            Some("2026-12-07T18:05:00.000Z"),
            &st
        ));
    }

    #[test]
    fn parses_rfc3339_utc_timestamps_and_builds_valid_ws_urls() {
        let ms = parse_iso_utc_epoch_ms("2026-12-08T18:30:00.500Z").expect("valid iso");
        assert!(ms > 1_700_000_000_000);
        assert_eq!(ms % 1000, 500);

        let ws_lan = build_ws_url("http://192.168.3.2:4100", "tk_123", "dev-win-1").unwrap();
        assert_eq!(ws_lan, "ws://192.168.3.2:4100/ws?ticket=tk_123&deviceId=dev-win-1");

        let wss_prod = build_ws_url("https://pane.example.com/", "tk_456", "dev-win-2").unwrap();
        assert_eq!(wss_prod, "wss://pane.example.com/ws?ticket=tk_456&deviceId=dev-win-2");
    }

    #[test]
    fn isolates_debug_sync_agent_mutexes_from_production() {
        #[cfg(debug_assertions)]
        {
            assert_eq!(sync_agent_mutex_name(), "Local\\PaneSyncAgentMutex_Test");
            assert_eq!(sync_apply_mutex_name(), "Local\\PaneSyncApplyMutex_Test");
        }
    }
}
