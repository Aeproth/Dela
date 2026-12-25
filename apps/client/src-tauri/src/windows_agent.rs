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
    app_data_dir, decide_temp_original_backup_plan,
    did_user_manually_change_desktop_wallpaper_for_paths, has_active_temp_wallpaper, load_config,
    originals_dir, save_config, should_trigger_local_revert, wallpapers_dir,
    NativeActiveTempWallpaper, OriginalBackupPlan,
};
use crate::platform::windows::show_toast_notification;
use crate::platform::{apply_wallpaper_file, get_current_wallpaper, list_monitors};
use crate::secure_store::windows_dpapi::{
    flush_pending_logout_revocations, load_tokens_from_path, refresh_tokens_locked,
};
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
pub struct PendingApplyAck {
    pub pane_id: String,
    pub applied_seq: u64,
    #[serde(default)]
    pub sync_marker: Option<String>,
    #[serde(default)]
    pub temp_wallpaper_id: Option<String>,
    pub home_applied: bool,
    pub lock_applied: bool,
    #[serde(default)]
    pub applied_at: Option<String>,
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
    pub applied_delivery_ids: Vec<String>,
    #[serde(default)]
    pub superseded_delivery_ids: Vec<String>,
    #[serde(default)]
    pub pending_apply_ack: Option<PendingApplyAck>,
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
    delivery_id: Option<String>,
    #[serde(default)]
    temp_wallpaper_id: Option<String>,
    #[serde(default)]
    temp_wallpaper_version: Option<u64>,
    #[serde(default)]
    original_asset_id: Option<String>,
    #[serde(default)]
    original_wallpaper_version: Option<u64>,
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    expires_at: Option<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_utc_rfc3339_ms(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;
    // Howard Hinnant civil-from-days algorithm (UTC Gregorian calendar)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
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
    let path = agent_state_path();
    for attempt in 0..5 {
        match fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(st) => return st,
                Err(_) if attempt < 4 => {
                    thread::sleep(Duration::from_millis(20 * (attempt + 1) as u64));
                }
                Err(_) => return SyncAgentState::default(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return SyncAgentState::default();
            }
            Err(_) if attempt < 4 => {
                thread::sleep(Duration::from_millis(20 * (attempt + 1) as u64));
            }
            Err(_) => return SyncAgentState::default(),
        }
    }
    SyncAgentState::default()
}

pub fn persist_pending_revert_ack(ack: PendingRevertAck) {
    let mut st = load_agent_state();
    st.pending_revert_ack = Some(ack);
    save_agent_state(&st);
}

pub fn save_agent_state(state: &SyncAgentState) {
    let path = agent_state_path();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_file_name(format!(
        "sync_agent_state.{}.{}.tmp",
        std::process::id(),
        nanos
    ));
    if let Ok(json) = serde_json::to_string_pretty(state) {
        if fs::write(&tmp, json).is_ok() {
            let mut renamed = false;
            for attempt in 0..5 {
                if fs::rename(&tmp, &path).is_ok() {
                    renamed = true;
                    break;
                }
                if attempt < 4 {
                    thread::sleep(Duration::from_millis(20 * (attempt + 1) as u64));
                }
            }
            if !renamed {
                let _ = fs::remove_file(&tmp);
            }
        }
    }
}

/// W-03 + WIN-C1 + Self-Audit H5: Clears ALL per-account config, sync markers, original/applied
/// wallpaper paths, and cached `agent_assets/` files under `sync_apply_mutex_name()` during logout
/// so Account B on the same Windows PC NEVER inherits Account A's private images or device ID.
pub fn reset_agent_state_for_logout() {
    let _lock = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 15_000).ok();
    let mut cfg = load_config();
    cfg.active_temp_wallpaper = None;
    cfg.device_id = None;
    cfg.auto_apply_pane_id = None;
    cfg.auto_apply_enabled = false;
    cfg.original_wallpaper_path = None;
    cfg.last_applied_wallpaper_path = None;
    let _ = save_config(&cfg);
    let assets_dir = agent_assets_dir();
    if let Ok(entries) = fs::read_dir(&assets_dir) {
        for entry in entries.flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
    let mut st = load_agent_state();
    st.ws_connected = false;
    st.applied_markers.clear();
    st.applied_seqs.clear();
    st.applied_delivery_ids.clear();
    st.superseded_delivery_ids.clear();
    st.pending_apply_ack = None;
    st.pending_revert_ack = None;
    st.last_error = None;
    save_agent_state(&st);
}

pub fn build_sync_marker(seq: u64, pending_updated_at: Option<&str>) -> String {
    match pending_updated_at.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ts) => format!("{seq}:{ts}"),
        None => seq.to_string(),
    }
}

pub fn has_applied_delivery_id(delivery_id: Option<&str>, state: &SyncAgentState) -> bool {
    match delivery_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => state.applied_delivery_ids.iter().any(|existing| existing == id),
        None => false,
    }
}

pub fn record_applied_delivery_id(delivery_id: Option<&str>, state: &mut SyncAgentState) {
    let Some(id) = delivery_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    state.applied_delivery_ids.retain(|existing| existing != id);
    state.applied_delivery_ids.push(id.to_string());
    if state.applied_delivery_ids.len() > 50 {
        let excess = state.applied_delivery_ids.len() - 50;
        state.applied_delivery_ids.drain(0..excess);
    }
}

pub fn has_superseded_delivery_id(delivery_id: Option<&str>, state: &SyncAgentState) -> bool {
    match delivery_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => state.superseded_delivery_ids.iter().any(|existing| existing == id),
        None => false,
    }
}

pub fn record_superseded_delivery_id(delivery_id: Option<&str>, state: &mut SyncAgentState) {
    let Some(id) = delivery_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    state.superseded_delivery_ids.retain(|existing| existing != id);
    state.superseded_delivery_ids.push(id.to_string());
    if state.superseded_delivery_ids.len() > 50 {
        let excess = state.superseded_delivery_ids.len() - 50;
        state.superseded_delivery_ids.drain(0..excess);
    }
}

pub fn is_delivery_expired(expires_at: Option<&str>, now_ms: u64) -> bool {
    let Some(iso) = expires_at.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    match parse_iso_utc_epoch_ms(iso) {
        Some(exp_ms) => exp_ms <= now_ms,
        None => false,
    }
}

pub fn build_register_device_ws_frame(device_id: &str) -> String {
    serde_json::json!({ "type": "register_device", "deviceId": device_id }).to_string()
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

/// Read-only probe checking via Win32 `OpenMutexW` whether the single-instance background
/// sync agent is alive without ever creating or hijacking mutex ownership.
pub fn is_sync_agent_running() -> bool {
    WindowsNamedMutexGuard::is_named_mutex_present(sync_agent_mutex_name())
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

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: i64) -> Option<i64> {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 => Some(if is_leap_year(year) { 29 } else { 28 }),
        _ => None,
    }
}

fn parse_iso_utc_epoch_ms(iso: &str) -> Option<u64> {
    // Strict RFC3339 parser supporting Z/z, ±HH:MM offsets, and 1..9 fractional digits
    let s = iso.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !(bytes[10] == b'T' || bytes[10] == b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: i64 = s.get(5..7)?.parse().ok()?;
    let day: i64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;

    let max_day = days_in_month(year, month)?;
    if !(1..=max_day).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=59).contains(&sec)
    {
        return None;
    }

    let mut pos = 19usize;
    let ms: i64 = if bytes.get(pos) == Some(&b'.') {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac = &s[frac_start..pos];
        if frac.is_empty() || frac.len() > 9 {
            return None;
        }
        match frac.len() {
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            _ => frac[0..3].parse::<i64>().ok()?,
        }
    } else {
        0
    };

    let tz = s.get(pos..)?;
    let offset_secs: i64 = if tz == "Z" || tz == "z" {
        0
    } else if tz.len() == 6 && (tz.starts_with('+') || tz.starts_with('-')) && tz.as_bytes()[3] == b':'
    {
        let sign: i64 = if tz.starts_with('+') { 1 } else { -1 };
        let oh: i64 = tz.get(1..3)?.parse().ok()?;
        let om: i64 = tz.get(4..6)?.parse().ok()?;
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    // Howard Hinnant civil-from-days algorithm
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_since_epoch = era * 146097 + doe - 719468;
    let secs = days_since_epoch * 86400 + hour * 3600 + min * 60 + sec - offset_secs;
    if secs < 0 {
        return None;
    }
    Some((secs as u64) * 1000 + (ms as u64))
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
    monitor_id: Option<&str>,
    existing_original_path: Option<&str>,
) -> Result<String, String> {
    // W-05: Refuse copying a Pane-rendered wallpaper inside `wallpapers_dir()`, and use
    // `backup_original_wallpaper_verified` (with TranscodedWallpaper + per-monitor fallback).
    let wall_dir_lower = wallpapers_dir().to_string_lossy().to_lowercase();
    let current_wall = monitor_id
        .and_then(|mid| crate::platform::windows::get_monitor_wallpaper(mid).ok().flatten())
        .or_else(|| get_current_wallpaper().ok().flatten());
    let current_is_pane_rendered = current_wall
        .as_deref()
        .map(|p| p.to_lowercase().starts_with(&wall_dir_lower))
        .unwrap_or(false);

    if !current_is_pane_rendered {
        if let Ok(verified) = crate::platform::windows::backup_original_wallpaper_verified(
            current_wall.as_deref(),
            monitor_id,
        ) {
            if is_valid_local_image(Path::new(&verified)) {
                return Ok(verified);
            }
        }
    }

    // Fallback 1: existing locally persisted verified original wallpaper
    if let Some(existing) = existing_original_path.map(str::trim).filter(|s| !s.is_empty()) {
        if is_valid_local_image(Path::new(existing)) {
            return Ok(existing.to_string());
        }
    }

    // Fallback 2: download server-stored shared original wallpaper if available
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
        if (200..300).contains(&resp.status)
            || resp.status == 404
            || resp.status == 409
            || resp.status == 410
        {
            st.pending_revert_ack = None;
            save_agent_state(&st);
        }
    }
}

fn flush_pending_apply_ack_locked(server_url: &str, device_id: &str) {
    let mut st = load_agent_state();
    let Some(ack) = st.pending_apply_ack.clone() else {
        return;
    };
    let mut ack_obj = serde_json::json!({
        "paneId": ack.pane_id,
        "appliedSeq": ack.applied_seq,
        "status": "synced",
    });
    if let Some(ref ts) = ack.sync_marker {
        if !ts.is_empty() {
            ack_obj["syncMarker"] = Value::String(ts.clone());
        }
    }
    if let Some(ref tid) = ack.temp_wallpaper_id {
        ack_obj["tempWallpaperId"] = Value::String(tid.clone());
        ack_obj["homeApplied"] = Value::Bool(ack.home_applied);
        ack_obj["lockApplied"] = Value::Bool(ack.lock_applied);
        if let Some(ref applied_iso) = ack.applied_at {
            if !applied_iso.is_empty() {
                ack_obj["appliedAt"] = Value::String(applied_iso.clone());
            }
        }
    }
    let path = format!("/api/devices/{device_id}/sync-ack");
    if let Ok(resp) = agent_authed_request("POST", server_url, &path, Some(&ack_obj.to_string())) {
        if (200..300).contains(&resp.status)
            || resp.status == 400
            || resp.status == 404
            || resp.status == 409
            || resp.status == 410
        {
            st.pending_apply_ack = None;
            save_agent_state(&st);
            if (200..300).contains(&resp.status) {
                if let Some(ref tid) = ack.temp_wallpaper_id {
                    if let Ok(parsed) = serde_json::from_slice::<Value>(&resp.body) {
                        if let Some(iso) = parsed
                            .get("temporaryWallpaper")
                            .and_then(|tw| tw.get("revertAt"))
                            .and_then(|v| v.as_str())
                        {
                            if let Some(ms) = parse_iso_utc_epoch_ms(iso) {
                                let mut cfg = load_config();
                                if let Some(ref mut active) = cfg.active_temp_wallpaper {
                                    if active.id == *tid {
                                        active.revert_at_epoch_ms = ms;
                                        let _ = save_config(&cfg);
                                    }
                                }
                            }
                        }
                    }
                }
            }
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

    // Parity with Android: query Windows 10/11 IDesktopWallpaper (detecting Settings image
    // changes, Solid Color, and per-monitor changes) — never overwrite a manual wallpaper!
    let expected_applied = active
        .applied_local_path
        .as_deref()
        .or(cfg.last_applied_wallpaper_path.as_deref());
    let observed_walls = crate::platform::windows::get_active_desktop_wallpapers(monitor_id.as_deref())
        .unwrap_or_default();
    if did_user_manually_change_desktop_wallpaper_for_paths(expected_applied, &observed_walls) {
        cfg.active_temp_wallpaper = None;
        let _ = save_config(&cfg);
        let mut st = load_agent_state();
        st.pending_revert_ack = Some(PendingRevertAck {
            temp_wallpaper_id: active.id.clone(),
            reverted: true,
            home_restored: false,
            lock_restored: false,
            error_message: Some(
                "Kept your manually changed desktop wallpaper instead of overwriting it.".into(),
            ),
        });
        save_agent_state(&st);
        drop(_guard);
        if let Some(server_url) = resolve_agent_server_url() {
            flush_pending_revert_ack(&server_url);
        }
        return;
    }

    let orig_exists = orig_path
        .as_deref()
        .map(|p| PathBuf::from(p).exists())
        .unwrap_or(false);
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

    // D-08: Only clear active_temp_wallpaper if revert succeeded OR backup file does not exist;
    // keep active state on transient Win32 errors so the watchdog retries automatically!
    if reverted || !orig_exists {
        cfg.active_temp_wallpaper = None;
        let _ = save_config(&cfg);
    }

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
    sync_pending_surfaces_internal(server_url, device_id, true)
}

/// Same sync pipeline invoked from the GUI process without overwriting `--sync-agent`'s `agent_pid`.
pub fn sync_pending_surfaces_from_gui(server_url: &str, device_id: &str) -> Result<usize, String> {
    sync_pending_surfaces_internal(server_url, device_id, false)
}

fn sync_pending_surfaces_internal(
    server_url: &str,
    device_id: &str,
    record_agent_pid: bool,
) -> Result<usize, String> {
    let mut total_applied = 0usize;
    for pass in 0..2 {
        let applied_pass = sync_pending_surfaces_pass(server_url, device_id, record_agent_pid)?;
        total_applied += applied_pass;
        // Post-run re-check when a wallpaper was applied so a second send arriving mid-download is never missed
        if applied_pass == 0 || pass == 1 {
            break;
        }
    }
    Ok(total_applied)
}

fn sync_pending_surfaces_pass(
    server_url: &str,
    device_id: &str,
    record_agent_pid: bool,
) -> Result<usize, String> {
    let start_auth_gen = load_tokens_from_path(&default_token_vault_path()).auth_generation;
    let _apply_lock = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 30_000)?;

    // Flush any queued offline revert or apply confirmation first
    drop(_apply_lock);
    flush_pending_revert_ack(server_url);
    let _apply_lock = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 30_000)?;
    flush_pending_apply_ack_locked(server_url, device_id);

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
    if record_agent_pid {
        st.agent_pid = std::process::id();
    }
    st.heartbeat_epoch_ms = now_epoch_ms();
    st.last_sync_at_ms = st.heartbeat_epoch_ms;

    let mut applied_count = 0usize;
    let mut wallpaper_applied_this_run = false;

    for item in items {
        if !item.allow_wallpaper {
            continue;
        }
        let marker = build_sync_marker(item.current_seq, item.pending_updated_at.as_deref());

        // D-08/D-14/D-15: Never apply already-expired or previously-superseded deliveries,
        // and notify server with status="superseded" (NEVER status="synced")!
        let delivery_expired = is_delivery_expired(item.expires_at.as_deref(), now_epoch_ms());
        let delivery_superseded =
            has_superseded_delivery_id(item.delivery_id.as_deref(), &st)
                || has_superseded_delivery_id(item.temp_wallpaper_id.as_deref(), &st);
        if delivery_expired || delivery_superseded {
            record_superseded_delivery_id(
                item.delivery_id
                    .as_deref()
                    .or(item.temp_wallpaper_id.as_deref()),
                &mut st,
            );
            let mut sup_ack = serde_json::json!({
                "paneId": item.pane_id,
                "appliedSeq": item.current_seq,
                "status": "superseded",
                "syncMarker": item.pending_updated_at,
                "errorMessage": if delivery_expired {
                    "Delivery expired before apply"
                } else {
                    "Superseded by newer wallpaper in sync batch"
                },
            });
            if let Some(ref tid) = item.temp_wallpaper_id {
                sup_ack["tempWallpaperId"] = Value::String(tid.clone());
            }
            let _ = agent_authed_request(
                "POST",
                server_url,
                &format!("/api/devices/{device_id}/sync-ack"),
                Some(&sup_ack.to_string()),
            );
            continue;
        }

        // Deduplication: if this exact deliveryId or send marker was already applied locally,
        // confirm ack without re-applying!
        let delivery_already_applied =
            has_applied_delivery_id(item.delivery_id.as_deref(), &st)
                || has_applied_delivery_id(item.temp_wallpaper_id.as_deref(), &st);
        if delivery_already_applied
            || is_same_send_already_applied(
                &item.pane_id,
                item.current_seq,
                item.pending_updated_at.as_deref(),
                &st,
            )
        {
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

        // D-06/D-08/D-15: If a newer wallpaper already applied earlier in this batch, record
        // strictly in superseded_delivery_ids (NEVER applied_delivery_ids/applied_markers) and
        // send explicit `superseded` status with `tempWallpaperId` so server never starts a timer.
        if wallpaper_applied_this_run {
            record_superseded_delivery_id(
                item.delivery_id
                    .as_deref()
                    .or(item.temp_wallpaper_id.as_deref()),
                &mut st,
            );
            let mut ack = serde_json::json!({
                "paneId": item.pane_id,
                "appliedSeq": item.current_seq,
                "status": "superseded",
                "syncMarker": item.pending_updated_at,
                "errorMessage": "Superseded by newer wallpaper in sync batch",
            });
            if let Some(ref tid) = item.temp_wallpaper_id {
                ack["tempWallpaperId"] = Value::String(tid.clone());
            }
            let _ = agent_authed_request(
                "POST",
                server_url,
                &format!("/api/devices/{device_id}/sync-ack"),
                Some(&ack.to_string()),
            );
            continue;
        }

        // 1. Fetch canonical SurfaceRenderDocument and UNWRAP `{ "surface": ... }` envelope (R-01 / W-01!)
        let surf_path = format!("/api/panes/{}/surface?target=desktop_wallpaper", item.pane_id);
        let surf_resp = agent_authed_request("GET", server_url, &surf_path, None)?;
        if !(200..300).contains(&surf_resp.status) {
            // Do NOT fall through and apply an OLDER wallpaper from items[1..] when the newest
            // item transiently failed! Abort this pass so the next sync retries the newest item.
            if surf_resp.status == 429 || surf_resp.status >= 500 {
                break;
            }
            continue;
        }
        let doc_root: Value = serde_json::from_slice(&surf_resp.body)
            .map_err(|e| format!("Malformed surface JSON: {e}"))?;
        let doc = doc_root.get("surface").cloned().unwrap_or(doc_root);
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
                        cfg.monitor_id.as_deref(),
                        cfg.original_wallpaper_path.as_deref(),
                    ) {
                        Ok(captured) => {
                            cfg.original_wallpaper_path = Some(captured.clone());
                            verified_original_path = Some(captured);
                            let _ = save_config(&cfg);
                        }
                        Err(err_msg) => {
                            let mut err_ack = serde_json::json!({
                                "paneId": item.pane_id,
                                "appliedSeq": st.applied_seqs.get(&item.pane_id).copied().unwrap_or(0),
                                "status": "missing_original",
                                "errorMessage": err_msg,
                                "tempWallpaperId": item.temp_wallpaper_id,
                                "homeApplied": false,
                                "lockApplied": false,
                            });
                            if let Some(ref ts) = item.pending_updated_at {
                                err_ack["syncMarker"] = Value::String(ts.clone());
                            }
                            let _ = agent_authed_request(
                                "POST",
                                server_url,
                                &format!("/api/devices/{device_id}/sync-ack"),
                                Some(&err_ack.to_string()),
                            );
                            st.last_error = Some(err_msg);
                            continue;
                        }
                    }
                }
                OriginalBackupPlan::AbortMissingLockedOriginal => {
                    let err_msg = "Refused temporary wallpaper apply: locked original backup is missing (Rule 8).".to_string();
                    let mut err_ack = serde_json::json!({
                        "paneId": item.pane_id,
                        "appliedSeq": st.applied_seqs.get(&item.pane_id).copied().unwrap_or(0),
                        "status": "missing_original",
                        "errorMessage": err_msg,
                        "tempWallpaperId": item.temp_wallpaper_id,
                        "homeApplied": false,
                        "lockApplied": false,
                    });
                    if let Some(ref ts) = item.pending_updated_at {
                        err_ack["syncMarker"] = Value::String(ts.clone());
                    }
                    let _ = agent_authed_request(
                        "POST",
                        server_url,
                        &format!("/api/devices/{device_id}/sync-ack"),
                        Some(&err_ack.to_string()),
                    );
                    st.last_error = Some(err_msg);
                    continue;
                }
            }
        } else if !has_active_temp && !locked_valid {
            // Permanent friend Pane with no original saved yet: capture real Windows wallpaper ONCE
            // so Settings -> Restore can always return to it!
            if let Ok(captured) = capture_verified_windows_original(
                server_url,
                None,
                cfg.monitor_id.as_deref(),
                cfg.original_wallpaper_path.as_deref(),
            ) {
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
            .filter(|s| !s.trim().is_empty())
        {
            if !assets.contains_key(bg_aid) {
                // D-12: If the background photo asset fails to download/decode, abort and retry
                // instead of rendering a blank wallpaper and reporting synced!
                let img = fetch_asset_rgba_cached(server_url, bg_aid)?;
                assets.insert(bg_aid.to_string(), img);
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

        // Auth-generation CAS guard: if logout or account switch happened while downloading/rendering,
        // abort BEFORE applying the wallpaper or touching native_config.json / sync_agent_state.json!
        let cur_auth = load_tokens_from_path(&default_token_vault_path());
        if cur_auth.tokens.is_none() || cur_auth.auth_generation != start_auth_gen {
            let _ = fs::remove_file(&png_path);
            return Ok(applied_count);
        }

        // 5. Apply desktop wallpaper via Win32 IDesktopWallpaper / SystemParametersInfoW
        let apply_res =
            apply_wallpaper_file(&png_path, cfg.monitor_id.as_deref(), cfg.wallpaper_fit)?;
        if !apply_res.applied {
            continue;
        }
        // Only prune older PNGs AFTER Win32 apply succeeds so `last_applied_wallpaper_path` stays valid on error!
        prune_old_wallpapers(&safe_pane, &png_path);

        wallpaper_applied_this_run = true;
        applied_count += 1;

        let post_apply_auth = load_tokens_from_path(&default_token_vault_path());
        if post_apply_auth.tokens.is_none() || post_apply_auth.auth_generation != start_auth_gen {
            return Ok(applied_count);
        }
        cfg.last_applied_wallpaper_path = Some(apply_res.path.clone());
        let _ = save_config(&cfg);

        st.applied_markers.insert(item.pane_id.clone(), marker);
        st.applied_seqs.insert(item.pane_id.clone(), doc_seq);
        record_applied_delivery_id(
            item.delivery_id
                .as_deref()
                .or(item.temp_wallpaper_id.as_deref()),
            &mut st,
        );
        st.last_error = None;
        save_agent_state(&st);

        // 6. Persist local offline-safe revert deadline IMMEDIATELY after OS apply succeeds
        // (BEFORE network /sync-ack) honoring `item.duration_ms` (24h in prod, or test TTL).
        let effective_duration_ms = item.duration_ms.unwrap_or(86_400_000).max(10_000);
        if let Some(ref tid) = item.temp_wallpaper_id {
            let mut cfg_local = load_config();
            cfg_local.active_temp_wallpaper = Some(NativeActiveTempWallpaper {
                id: tid.clone(),
                version: item.temp_wallpaper_version.unwrap_or(1),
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
                revert_at_epoch_ms: now_epoch_ms() + effective_duration_ms,
                original_local_path: verified_original_path.clone(),
                applied_local_path: Some(apply_res.path.clone()),
                original_asset_id: item.original_asset_id.clone(),
                original_wallpaper_version: item.original_wallpaper_version.unwrap_or(0),
                kept_permanent: false,
            });
            let _ = save_config(&cfg_local);
        }

        // 7. Confirm delivery to server via `/sync-ack` (or persist durable pending_apply_ack if offline)
        let applied_at_iso = format_utc_rfc3339_ms(now_epoch_ms());
        let pending_ack = PendingApplyAck {
            pane_id: item.pane_id.clone(),
            applied_seq: doc_seq,
            sync_marker: item.pending_updated_at.clone(),
            temp_wallpaper_id: item.temp_wallpaper_id.clone(),
            home_applied: true,
            lock_applied: false,
            applied_at: Some(applied_at_iso.clone()),
        };
        let mut ack_obj = serde_json::json!({
            "paneId": pending_ack.pane_id,
            "appliedSeq": pending_ack.applied_seq,
            "status": "synced",
        });
        if let Some(ref ts) = pending_ack.sync_marker {
            ack_obj["syncMarker"] = Value::String(ts.clone());
        }
        if let Some(ref tid) = pending_ack.temp_wallpaper_id {
            ack_obj["tempWallpaperId"] = Value::String(tid.clone());
            ack_obj["homeApplied"] = Value::Bool(true);
            ack_obj["lockApplied"] = Value::Bool(false);
            ack_obj["appliedAt"] = Value::String(applied_at_iso);
        }
        let ack_resp = agent_authed_request(
            "POST",
            server_url,
            &format!("/api/devices/{device_id}/sync-ack"),
            Some(&ack_obj.to_string()),
        );

        let ack_succeeded = matches!(ack_resp, Ok(ref ar) if (200..300).contains(&ar.status));
        if !ack_succeeded {
            st.pending_apply_ack = Some(pending_ack);
            save_agent_state(&st);
        } else {
            st.pending_apply_ack = None;
            save_agent_state(&st);
            // Reconcile authoritative server revert deadline when /sync-ack succeeds
            if let (Some(ref tid), Ok(ref ar)) = (&item.temp_wallpaper_id, &ack_resp) {
                if let Ok(parsed) = serde_json::from_slice::<Value>(&ar.body) {
                    if let Some(tw) = parsed.get("temporaryWallpaper") {
                        let mut cfg_latest = load_config();
                        if let Some(ref mut active) = cfg_latest.active_temp_wallpaper {
                            if active.id == *tid {
                                if let Some(iso) = tw.get("revertAt").and_then(|v| v.as_str()) {
                                    if let Some(ms) = parse_iso_utc_epoch_ms(iso) {
                                        active.revert_at_epoch_ms = ms;
                                    }
                                }
                                if let Some(v) = tw.get("version").and_then(|v| v.as_u64()) {
                                    active.version = v;
                                }
                                if let Some(oa) = tw.get("originalAssetId").and_then(|v| v.as_str()) {
                                    active.original_asset_id = Some(oa.to_string());
                                }
                                if let Some(ov) = tw.get("originalWallpaperVersion").and_then(|v| v.as_u64()) {
                                    active.original_wallpaper_version = ov;
                                }
                                let _ = save_config(&cfg_latest);
                            }
                        }
                    }
                }
            }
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
                if status == "expired_pending_revert" && !tid.is_empty() {
                    // WIN-H6 + Self-Audit C1 FIX: Mark `revert_at_epoch_ms = 1` (NEVER `0`, which
                    // `should_trigger_local_revert` treats as disabled!) so immediate revert runs
                    // AND any transient Win32 failure is retried automatically by the 20s watchdog.
                    let mut should_revert = false;
                    if let Ok(_lock) = WindowsNamedMutexGuard::acquire(sync_apply_mutex_name(), 5_000) {
                        let mut cfg = load_config();
                        if let Some(ref mut active) = cfg.active_temp_wallpaper {
                            if active.id == tid {
                                active.revert_at_epoch_ms = 1;
                                let _ = save_config(&cfg);
                                should_revert = true;
                            }
                        }
                    }
                    if should_revert {
                        run_temp_revert_check();
                    }
                } else if matches!(status, "kept_permanent" | "reverted" | "superseded" | "declined")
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
                            // W-05 / Rule 6: On cross-device `kept_permanent`, promote the kept
                            // wallpaper into `originals_dir()` so future temp sends revert to it!
                            if status == "kept_permanent" {
                                if let Some(ref kept_src) = cfg.last_applied_wallpaper_path {
                                    let src_p = PathBuf::from(kept_src);
                                    if is_valid_local_image(&src_p) {
                                        if let Ok(bytes) = fs::read(&src_p) {
                                            let ext = detect_ext(&bytes);
                                            let dest = originals_dir()
                                                .join(format!("original-kept-{}.{ext}", now_epoch_ms()));
                                            if fs::write(&dest, &bytes).is_ok()
                                                && is_valid_local_image(&dest)
                                            {
                                                cfg.original_wallpaper_path =
                                                    Some(dest.to_string_lossy().into_owned());
                                            }
                                        }
                                    }
                                }
                            }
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
        // Flush any queued offline logout revocations even while logged out or after Account B login
        let _ = flush_pending_logout_revocations(&default_token_vault_path());

        let cfg = load_config();
        let server_url = resolve_agent_server_url();
        let device_id = cfg.device_id.clone().filter(|s| !s.trim().is_empty());
        let tokens_loaded = load_tokens_from_path(&default_token_vault_path());
        let ws_auth_generation = tokens_loaded.auth_generation;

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
                let _ = ws.send_text(&build_register_device_ws_frame(&dev_id));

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
                        // If user signed out or switched accounts (auth_generation changed), close socket cleanly right away
                        if elapsed_s % 5 == 0 {
                            let check = load_tokens_from_path(&default_token_vault_path());
                            if check.tokens.is_none() || check.auth_generation != ws_auth_generation {
                                ping_ws.close();
                                break;
                            }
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

    #[test]
    fn uses_register_device_ws_protocol_skips_expired_and_deduplicates_delivery_ids() {
        // D-08: Must emit canonical `register_device` WS frame accepted by server schema
        let frame = build_register_device_ws_frame("dev-win-99");
        let parsed: Value = serde_json::from_str(&frame).expect("valid json");
        assert_eq!(parsed["type"], "register_device");
        assert_eq!(parsed["deviceId"], "dev-win-99");

        // Delivery expiry check
        let now_ms = parse_iso_utc_epoch_ms("2026-12-22T12:00:00.000Z").unwrap();
        assert!(is_delivery_expired(Some("2026-12-22T11:59:59.000Z"), now_ms));
        assert!(is_delivery_expired(Some("2026-12-22T12:00:00.000Z"), now_ms));
        assert!(!is_delivery_expired(Some("2026-12-22T12:02:00.000Z"), now_ms));
        assert!(!is_delivery_expired(None, now_ms));

        // Strict RFC3339 parser (offsets, fractional precision, leap years & invalid date rejection)
        let utc_ms = parse_iso_utc_epoch_ms("2026-12-22T12:00:00.123456Z").unwrap();
        let plus2_ms = parse_iso_utc_epoch_ms("2026-12-22T14:00:00.123+02:00").unwrap();
        assert_eq!(utc_ms, plus2_ms);
        assert!(parse_iso_utc_epoch_ms("2026-02-29T12:00:00Z").is_none()); // 2026 not leap year
        assert!(parse_iso_utc_epoch_ms("2028-02-29T12:00:00Z").is_some()); // 2028 leap year
        assert!(parse_iso_utc_epoch_ms("2026-13-45T99:99:99Z").is_none());

        // Delivery ID deduplication vs superseded ring buffers stay strictly separated (D-15)
        let mut st = SyncAgentState::default();
        assert!(!has_applied_delivery_id(Some("del-abc-1"), &st));
        record_applied_delivery_id(Some("del-abc-1"), &mut st);
        assert!(has_applied_delivery_id(Some("del-abc-1"), &st));
        assert!(!has_superseded_delivery_id(Some("del-abc-1"), &st));

        record_superseded_delivery_id(Some("del-old-shadowed"), &mut st);
        assert!(has_superseded_delivery_id(Some("del-old-shadowed"), &st));
        assert!(!has_applied_delivery_id(Some("del-old-shadowed"), &st));
    }
}
