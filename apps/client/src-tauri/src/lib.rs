pub mod config;
pub mod csp;
pub mod platform;
pub mod secure_store;
#[cfg(target_os = "windows")]
pub mod surface_renderer;
#[cfg(target_os = "windows")]
pub mod windows_agent;
#[cfg(target_os = "windows")]
pub mod windows_http;

use std::borrow::Cow;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::http::header::HeaderValue;
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(desktop)]
use tauri::{PhysicalPosition, WebviewWindow, WindowEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[cfg(desktop)]
use crate::config::should_trigger_local_revert;
#[cfg(not(target_os = "android"))]
use crate::config::{
    decide_temp_original_backup_plan, has_active_temp_wallpaper, OriginalBackupPlan,
};
use crate::config::{
    app_data_dir, did_user_manually_change_desktop_wallpaper_for_paths, load_config, originals_dir,
    save_config, wallpapers_dir, NativeActiveTempWallpaper, NativeIntegrationConfig, WallpaperFit,
};
#[cfg(desktop)]
use crate::config::OverlayCorner;
use crate::platform::notifications::{NotificationManager, NotificationResult};
use crate::platform::{
    apply_wallpaper_file, build_platform_capabilities, get_autostart_enabled,
    get_current_wallpaper, list_monitors, set_autostart, ApplyWallpaperResult, MonitorInfo,
    PlatformCapabilities,
};
use crate::secure_store::{
    NativeAuthRefreshResult, NativeLogoutResult, SecureTokenClearResult, SecureTokenLoadResult,
    SecureTokenSaveResult, StoredAuthTokens,
};

#[cfg(target_os = "android")]
pub struct AndroidBridge(pub tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
fn init_android_bridge() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::<tauri::Wry>::new("pane-android")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.pane.app", "PaneAndroidPlugin")?;
            app.manage(AndroidBridge(handle));
            Ok(())
        })
        .build()
}

pub struct NativeAppState {
    pub config: Mutex<NativeIntegrationConfig>,
    pub notifications: NotificationManager,
    #[cfg(desktop)]
    pub status_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    pub latest_sticky_json: Mutex<Option<String>>,
}

impl NativeAppState {
    fn new() -> Self {
        let mut cfg = load_config();
        // Keep launch_on_startup synchronized with the real OS registry state
        if let Ok(actual) = get_autostart_enabled() {
            cfg.launch_on_startup = actual;
        }
        Self {
            config: Mutex::new(cfg),
            notifications: NotificationManager::new(Duration::from_secs(300)),
            #[cfg(desktop)]
            status_menu_item: Mutex::new(None),
            latest_sticky_json: Mutex::new(None),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidSyncSessionPayload {
    pub server_url: String,
    pub device_id: String,
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    pub user_id: Option<String>,
    pub debounce_ms: Option<u64>,
    #[serde(default)]
    pub server_fcm_configured: Option<bool>,
    #[serde(default)]
    pub explicit_logout: Option<bool>,
}

fn sanitize_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect()
}

fn prune_old_wallpapers(pane_prefix: &str, keep_path: &PathBuf) {
    let dir = wallpapers_dir();
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut matches: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p != keep_path
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.starts_with(pane_prefix) && n.ends_with(".png"))
                        .unwrap_or(false)
            })
            .collect();
        matches.sort();
        // Keep at most 1 previous file for fast debugging, delete older ones
        if matches.len() > 1 {
            for old in &matches[..matches.len() - 1] {
                let _ = fs::remove_file(old);
            }
        }
    }
}

#[cfg(desktop)]
fn position_overlay_window(window: &WebviewWindow, corner: OverlayCorner) {
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let size = monitor.size();
        let pos = monitor.position();
        let scale = monitor.scale_factor();
        let win_w = (336.0 * scale) as i32;
        let win_h = (390.0 * scale) as i32;
        let margin = (24.0 * scale) as i32;
        let taskbar_pad = (64.0 * scale) as i32;

        let x = match corner {
            OverlayCorner::TopLeft | OverlayCorner::BottomLeft => pos.x + margin,
            OverlayCorner::TopRight | OverlayCorner::BottomRight => {
                pos.x + (size.width as i32) - win_w - margin
            }
        };
        let y = match corner {
            OverlayCorner::TopLeft | OverlayCorner::TopRight => pos.y + margin,
            OverlayCorner::BottomLeft | OverlayCorner::BottomRight => {
                pos.y + (size.height as i32) - win_h - taskbar_pad
            }
        };

        let _ = window.set_position(PhysicalPosition::new(x.max(0), y.max(0)));
    }
}

fn rewrite_response_csp_headers(
    response: &mut tauri::http::Response<Cow<'static, [u8]>>,
    configured_server: Option<&str>,
    allow_http_cleartext: bool,
) {
    let mut updated_csp = false;
    if let Some(csp_header) = response.headers_mut().get_mut("Content-Security-Policy") {
        if let Ok(current_csp) = csp_header.to_str() {
            let updated = crate::csp::apply_configured_server_to_csp(
                current_csp,
                configured_server,
                allow_http_cleartext,
            );
            if let Ok(val) = HeaderValue::from_str(&updated) {
                *csp_header = val;
                updated_csp = true;
            }
        }
    }
    if updated_csp {
        // Ensure Save Server + reload always receives the fresh per-origin CSP header.
        response
            .headers_mut()
            .insert("Cache-Control", HeaderValue::from_static("no-store"));
    }
}

fn inject_dynamic_csp_for_response(
    app_handle: &AppHandle,
    response: &mut tauri::http::Response<Cow<'static, [u8]>>,
) {
    // Tauri selects `security.csp` whenever `custom-protocol` is enabled (including debug test
    // builds such as Android `Pane Test` and isolated Windows test EXE), not only in release.
    // Release builds strictly keep `allow_http_cleartext = false` (HTTPS/WSS only); debug builds
    // allow the single explicitly configured LAN/local HTTP+WS server origin in `connect-src`.
    let allow_http_cleartext = cfg!(debug_assertions);
    let configured_server = app_handle
        .state::<NativeAppState>()
        .config
        .lock()
        .ok()
        .and_then(|c| c.server_url.clone());
    rewrite_response_csp_headers(response, configured_server.as_deref(), allow_http_cleartext);
}

#[cfg(desktop)]
fn ensure_sticky_overlay_window(
    app: &AppHandle,
    cfg: &NativeIntegrationConfig,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window("sticky-overlay") {
        let _ = existing.set_always_on_top(cfg.sticky_overlay_always_on_top);
        return Ok(existing);
    }

    let csp_handle = app.clone();
    let mut overlay_builder = WebviewWindowBuilder::new(
        app,
        "sticky-overlay",
        WebviewUrl::App("index.html?window=sticky-overlay".into()),
    )
    .title("Pane Sticky Note")
    .inner_size(336.0, 390.0)
    .min_inner_size(280.0, 260.0)
    .decorations(false)
    .transparent(true)
    .skip_taskbar(true)
    .always_on_top(cfg.sticky_overlay_always_on_top)
    .visible(false);

    #[cfg(all(target_os = "windows", debug_assertions))]
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        overlay_builder = overlay_builder.data_directory(crate::config::app_data_dir().join("webview2"));
    }

    let win = overlay_builder
    .on_web_resource_request(move |_req, resp| {
        inject_dynamic_csp_for_response(&csp_handle, resp);
    })
    .build()
    .map_err(|e| format!("Failed creating sticky-overlay window: {e}"))?;

    position_overlay_window(&win, cfg.sticky_overlay_corner);

    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = win_clone.hide();
        }
    });

    Ok(win)
}

/// Pins Windows native auth refresh & logout requests to the stored session server origin
/// (matching Android `PanePolicy.resolvePinnedSessionServerUrl`) so a compromised WebView
/// can NEVER redirect DPAPI-protected refresh/access tokens to an arbitrary HTTPS host.
#[cfg(target_os = "windows")]
fn resolve_pinned_windows_session_server_url(
    stored_url: Option<&str>,
    candidate_url: Option<&str>,
) -> Result<String, String> {
    let allow_http = cfg!(debug_assertions);
    let fallback = crate::csp::build_default_server_url().or_else(|| {
        if allow_http {
            crate::csp::default_debug_server_url()
        } else {
            None
        }
    });
    let pinned = crate::csp::resolve_effective_server_origin(stored_url, fallback, allow_http);
    let candidate_trimmed = candidate_url
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(pinned_origin) = pinned {
        if let Some(cand) = candidate_trimmed {
            let cand_norm = crate::csp::normalize_configured_server_origin(cand, allow_http)?;
            if !cand_norm.eq_ignore_ascii_case(&pinned_origin) {
                return Err(
                    "Refused auth request to server origin that does not match pinned session origin"
                        .into(),
                );
            }
        }
        return Ok(pinned_origin);
    }

    match candidate_trimmed {
        Some(cand) => crate::csp::normalize_configured_server_origin(cand, allow_http),
        None => Err("No Pane server URL is configured".into()),
    }
}

#[tauri::command]
async fn refresh_native_auth_tokens(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] server_url: Option<String>,
    #[allow(unused_variables)] failed_access_token: Option<String>,
    #[allow(unused_variables)] failed_refresh_token: Option<String>,
) -> Result<NativeAuthRefreshResult, String> {
    #[cfg(target_os = "windows")]
    {
        let stored_url = app
            .state::<NativeAppState>()
            .config
            .lock()
            .ok()
            .and_then(|c| c.server_url.clone())
            .or_else(|| load_config().server_url);
        let resolved_url = match resolve_pinned_windows_session_server_url(
            stored_url.as_deref(),
            server_url.as_deref(),
        ) {
            Ok(u) => u,
            Err(err) => {
                return Ok(NativeAuthRefreshResult {
                    supported: true,
                    refreshed: false,
                    auth_rejected: false,
                    access_token: None,
                    refresh_token: None,
                    expires_in_seconds: 900,
                    native_refresh_managed: false,
                    auth_generation: 0,
                    error: Some(err),
                });
            }
        };
        let vault_path = crate::secure_store::default_token_vault_path();
        let res = tauri::async_runtime::spawn_blocking(move || {
            crate::secure_store::windows_dpapi::refresh_tokens_locked(
                &vault_path,
                &resolved_url,
                failed_access_token.as_deref(),
                failed_refresh_token.as_deref(),
            )
        })
        .await
        .map_err(|e| format!("refresh_native_auth_tokens join error: {e}"))?;
        return Ok(res);
    }

    #[cfg(target_os = "android")]
    {
        let _ = failed_refresh_token;
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "refreshAuthTokensLocked",
                serde_json::json!({
                    "serverUrl": server_url,
                    "failedAccessToken": failed_access_token,
                }),
            )
            .await
            .map_err(|e| format!("refreshAuthTokensLocked failed: {e}"))?;
        // Android native Kotlin vault is the SOLE owner of refresh tokens: NEVER forward
        // refreshToken back to the WebView over Tauri IPC.
        return Ok(NativeAuthRefreshResult {
            supported: resp.get("supported").and_then(|v| v.as_bool()).unwrap_or(true),
            refreshed: resp.get("refreshed").and_then(|v| v.as_bool()).unwrap_or(false),
            auth_rejected: resp
                .get("authRejected")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            access_token: resp
                .get("accessToken")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            refresh_token: None,
            expires_in_seconds: resp
                .get("expiresInSeconds")
                .and_then(|v| v.as_u64())
                .unwrap_or(900),
            native_refresh_managed: true,
            auth_generation: resp
                .get("authGeneration")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            error: resp.get("error").and_then(|v| v.as_str()).map(|s| s.to_string()),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        Ok(NativeAuthRefreshResult {
            supported: false,
            refreshed: false,
            auth_rejected: false,
            access_token: None,
            refresh_token: None,
            expires_in_seconds: 900,
            native_refresh_managed: false,
            auth_generation: 0,
            error: None,
        })
    }
}

#[tauri::command]
fn get_platform_capabilities() -> PlatformCapabilities {
    build_platform_capabilities()
}

#[tauri::command]
async fn save_secure_auth_tokens(
    #[allow(unused_variables)] app: AppHandle,
    tokens: StoredAuthTokens,
) -> Result<SecureTokenSaveResult, String> {
    #[cfg(target_os = "windows")]
    {
        let path = crate::secure_store::default_token_vault_path();
        let res = crate::secure_store::windows_dpapi::save_tokens_to_path(&path, &tokens)?;
        if res.verified {
            // Ensure independent headless Windows background sync agent is active as soon as authenticated
            let _ = crate::windows_agent::ensure_sync_agent_running();
        }
        return Ok(res);
    }

    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "saveSecureAuthTokens",
                serde_json::json!({
                    "accessToken": tokens.access_token,
                    "refreshToken": tokens.refresh_token,
                }),
            )
            .await
            .map_err(|e| format!("saveSecureAuthTokens failed: {e}"))?;
        let verified = resp.get("verified").and_then(|v| v.as_bool()).unwrap_or(false);
        let auth_generation = resp
            .get("authGeneration")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        return Ok(SecureTokenSaveResult {
            supported: true,
            verified,
            auth_generation,
            backend: "android-keystore-aes-gcm".into(),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = tokens;
        Ok(SecureTokenSaveResult {
            supported: false,
            verified: false,
            auth_generation: 0,
            backend: "unsupported".into(),
        })
    }
}

#[tauri::command]
async fn load_secure_auth_tokens(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<SecureTokenLoadResult, String> {
    #[cfg(target_os = "windows")]
    {
        let path = crate::secure_store::default_token_vault_path();
        return Ok(crate::secure_store::windows_dpapi::load_tokens_from_path(&path));
    }

    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "loadSecureAuthTokens",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("loadSecureAuthTokens failed: {e}"))?;
        let corrupted = resp.get("corrupted").and_then(|v| v.as_bool()).unwrap_or(false);
        let temporarily_unavailable = resp
            .get("temporarilyUnavailable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let has_refresh_token = resp
            .get("hasRefreshToken")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let auth_generation = resp
            .get("authGeneration")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let error = resp.get("error").and_then(|v| v.as_str()).map(|s| s.to_string());
        // Android native vault is sole owner of refreshToken: strip refresh_token before returning to WebView
        let tokens = resp
            .get("tokens")
            .and_then(|v| serde_json::from_value::<StoredAuthTokens>(v.clone()).ok())
            .map(|mut t| {
                t.refresh_token.clear();
                t
            });
        return Ok(SecureTokenLoadResult {
            supported: true,
            tokens,
            corrupted,
            temporarily_unavailable,
            has_refresh_token,
            native_refresh_managed: true,
            auth_generation,
            error,
            backend: "android-keystore-aes-gcm".into(),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        Ok(SecureTokenLoadResult {
            supported: false,
            tokens: None,
            corrupted: false,
            temporarily_unavailable: false,
            has_refresh_token: false,
            native_refresh_managed: false,
            auth_generation: 0,
            error: None,
            backend: "unsupported".into(),
        })
    }
}

/// Validates server-URL switching rules independently of platform IPC:
/// - Rejects switching while active tokens exist (logged-out state required).
/// - Rejects switching while the secure vault is temporarily unavailable (never wipes unreadable vault).
/// - Validates and normalizes target server origin according to release/debug policy.
pub(crate) fn validate_server_switch(
    next_url_raw: Option<&str>,
    allow_http_cleartext: bool,
    has_active_tokens: bool,
    vault_temporarily_unavailable: bool,
) -> Result<Option<String>, String> {
    if vault_temporarily_unavailable {
        return Err(
            "Secure token storage is temporarily unavailable. Retry before switching servers."
                .into(),
        );
    }
    if has_active_tokens {
        return Err("Sign out before changing the Pane server URL.".into());
    }
    match next_url_raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Ok(Some(crate::csp::normalize_configured_server_origin(
            raw,
            allow_http_cleartext,
        )?)),
        None => Ok(None),
    }
}

#[tauri::command]
fn get_runtime_server_policy() -> serde_json::Value {
    let is_debug = cfg!(debug_assertions);
    serde_json::json!({
        "isDebugTestBuild": is_debug,
        "allowHttpCleartext": is_debug,
        "defaultTestServerUrl": crate::csp::default_debug_server_url(),
    })
}

#[tauri::command]
fn get_configured_server_url(state: State<'_, NativeAppState>) -> Option<String> {
    let allow_http = cfg!(debug_assertions);
    let stored = state
        .config
        .lock()
        .expect("config lock")
        .server_url
        .clone();
    let fallback = crate::csp::build_default_server_url().or_else(|| {
        if allow_http {
            crate::csp::default_debug_server_url()
        } else {
            None
        }
    });
    crate::csp::resolve_effective_server_origin(stored.as_deref(), fallback, allow_http)
}

/// One-time migration helper for upgrading existing installations that stored `pane.server.url.v1`
/// only in WebView `localStorage`. Refuses to overwrite an already-configured native `server_url`.
#[tauri::command]
async fn bootstrap_initial_server_url(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    url: String,
) -> Result<Option<String>, String> {
    let allow_http = cfg!(debug_assertions);
    let normalized = crate::csp::normalize_configured_server_origin(&url, allow_http)?;
    let existing = {
        let mut cfg = state.config.lock().expect("config lock");
        if cfg.server_url.is_some() {
            cfg.server_url.clone()
        } else {
            cfg.server_url = Some(normalized.clone());
            save_config(&cfg)?;
            None
        }
    };
    if let Some(prev) = existing {
        return Ok(Some(prev));
    }
    #[cfg(target_os = "android")]
    if let Some(bridge) = app.try_state::<AndroidBridge>() {
        let _ = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "setNativeServerUrl",
                serde_json::json!({ "serverUrl": normalized }),
            )
            .await;
    }
    Ok(Some(normalized))
}

#[tauri::command]
async fn set_configured_server_url(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    url: Option<String>,
) -> Result<Option<String>, String> {
    let allow_http = cfg!(debug_assertions);

    // Inspect OS secure token vault first to enforce logged-out state
    let vault_status = load_secure_auth_tokens(app.clone()).await?;
    let validated = validate_server_switch(
        url.as_deref(),
        allow_http,
        vault_status.tokens.is_some() || vault_status.has_refresh_token,
        vault_status.temporarily_unavailable,
    )?;

    // Always clear any residual/stale token artifacts BEFORE activating the new server URL
    let _ = clear_secure_auth_tokens(app.clone(), state.clone()).await?;

    {
        let mut cfg = state.config.lock().expect("config lock");
        cfg.server_url = validated.clone();
        save_config(&cfg)?;
    }
    #[cfg(target_os = "android")]
    if let Some(bridge) = app.try_state::<AndroidBridge>() {
        let _ = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "setNativeServerUrl",
                serde_json::json!({ "serverUrl": validated }),
            )
            .await;
    }
    Ok(validated)
}

#[tauri::command]
async fn clear_secure_auth_tokens(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] state: State<'_, NativeAppState>,
) -> Result<SecureTokenClearResult, String> {
    #[cfg(target_os = "windows")]
    {
        let path = crate::secure_store::default_token_vault_path();
        let res = crate::secure_store::windows_dpapi::clear_tokens_at_path(&path);
        // W-03: Clear per-account sync-agent markers, pending ACKs, active temp wallpaper,
        // cached sticky overlay note, and hide any visible floating sticky overlay on logout.
        crate::windows_agent::reset_agent_state_for_logout();
        let fresh = load_config();
        if let Ok(mut cfg) = state.config.lock() {
            *cfg = fresh;
        }
        if let Ok(mut latest) = state.latest_sticky_json.lock() {
            *latest = None;
        }
        #[cfg(desktop)]
        if let Some(win) = app.get_webview_window("sticky-overlay") {
            let _ = win.hide();
        }
        return Ok(res);
    }

    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "clearSecureAuthTokens",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("clearSecureAuthTokens failed: {e}"))?;
        let auth_generation = resp
            .get("authGeneration")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        return Ok(SecureTokenClearResult {
            supported: true,
            cleared: true,
            auth_generation,
            backend: "android-keystore-aes-gcm".into(),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        Ok(SecureTokenClearResult {
            supported: false,
            cleared: false,
            auth_generation: 0,
            backend: "unsupported".into(),
        })
    }
}

#[tauri::command]
async fn logout_native_session(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] state: State<'_, NativeAppState>,
    server_url: Option<String>,
    device_id: Option<String>,
    all_devices: Option<bool>,
) -> Result<NativeLogoutResult, String> {
    let revoke_all = all_devices.unwrap_or(false);

    #[cfg(target_os = "windows")]
    {
        let stored_url = state
            .config
            .lock()
            .ok()
            .and_then(|c| c.server_url.clone())
            .or_else(|| load_config().server_url);
        let resolved_url = resolve_pinned_windows_session_server_url(
            stored_url.as_deref(),
            server_url.as_deref(),
        )
        .ok()
        .or_else(|| stored_url.filter(|s| !s.trim().is_empty()));
        let resolved_dev = device_id
            .and_then(|s| {
                let t = s.trim().to_string();
                if t.len() >= 8 { Some(t) } else { None }
            })
            .or_else(|| load_config().device_id);
        let vault_path = crate::secure_store::default_token_vault_path();
        let res = tauri::async_runtime::spawn_blocking(move || {
            // Reset per-account agent config/state immediately after vault wipe and BEFORE
            // blocking HTTP revocation so a rapid Account B login is NEVER wiped by a late timeout!
            crate::secure_store::windows_dpapi::logout_and_revoke_at_path_with_local_hook(
                &vault_path,
                resolved_url.as_deref(),
                resolved_dev.as_deref(),
                revoke_all,
                || crate::windows_agent::reset_agent_state_for_logout(),
            )
        })
        .await
        .map_err(|e| format!("logout_native_session join error: {e}"))?;

        let fresh = load_config();
        if let Ok(mut cfg) = state.config.lock() {
            *cfg = fresh;
        }
        if let Ok(mut latest) = state.latest_sticky_json.lock() {
            *latest = None;
        }
        #[cfg(desktop)]
        if let Some(win) = app.get_webview_window("sticky-overlay") {
            let _ = win.hide();
        }
        return Ok(res);
    }

    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "logoutNativeSession",
                serde_json::json!({
                    "serverUrl": server_url,
                    "deviceId": device_id,
                    "allDevices": revoke_all,
                }),
            )
            .await
            .map_err(|e| format!("logoutNativeSession failed: {e}"))?;
        return Ok(NativeLogoutResult {
            supported: resp.get("supported").and_then(|v| v.as_bool()).unwrap_or(true),
            revoked_on_server: resp
                .get("revokedOnServer")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            queued_offline: resp
                .get("queuedOffline")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            auth_generation: resp
                .get("authGeneration")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            error: resp.get("error").and_then(|v| v.as_str()).map(|s| s.to_string()),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = (server_url, device_id, revoke_all);
        Ok(NativeLogoutResult {
            supported: false,
            revoked_on_server: false,
            queued_offline: false,
            auth_generation: 0,
            error: None,
        })
    }
}

#[tauri::command]
async fn get_or_create_native_device_id(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] state: State<'_, NativeAppState>,
    preferred_id: Option<String>,
    force_replace: Option<bool>,
) -> Result<String, String> {
    let replace = force_replace.unwrap_or(false);
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getOrCreateStableDeviceId",
                serde_json::json!({ "preferredId": preferred_id, "forceReplace": replace }),
            )
            .await
            .map_err(|e| format!("getOrCreateStableDeviceId failed: {e}"))?;
        let id = resp
            .get("deviceId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 8)
            .ok_or_else(|| "Missing deviceId from Android plugin".to_string())?;
        return Ok(id);
    }

    #[cfg(not(target_os = "android"))]
    {
        #[cfg(target_os = "windows")]
        let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
            crate::windows_agent::sync_apply_mutex_name(),
            5_000,
        )
        .ok();
        let disk_cfg = load_config();
        let mut cfg = state.config.lock().expect("config lock");
        *cfg = disk_cfg;
        if !replace {
            if let Some(existing) = cfg.device_id.clone().filter(|s| s.trim().len() >= 8) {
                return Ok(existing);
            }
        }
        let chosen = preferred_id
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 8 && s.len() <= 80)
            .unwrap_or_else(|| {
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let pid = std::process::id();
                format!("dev-desk-{ts:x}-{pid:x}")
            });
        cfg.device_id = Some(chosen.clone());
        let _ = save_config(&cfg);
        Ok(chosen)
    }
}

#[tauri::command]
fn get_windows_sync_agent_status() -> serde_json::Value {
    #[cfg(target_os = "windows")]
    {
        let st = crate::windows_agent::get_sync_agent_status();
        serde_json::to_value(st).unwrap_or_else(|_| serde_json::json!({ "supported": true, "running": false }))
    }
    #[cfg(not(target_os = "windows"))]
    {
        serde_json::json!({ "supported": false, "running": false })
    }
}

#[tauri::command]
fn ensure_windows_sync_agent() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = crate::windows_agent::ensure_sync_agent_running()?;
        let st = crate::windows_agent::get_sync_agent_status();
        return Ok(
            serde_json::to_value(st)
                .unwrap_or_else(|_| serde_json::json!({ "supported": true, "running": true })),
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "supported": false, "running": false }))
    }
}

#[tauri::command]
async fn trigger_windows_sync_now(
    #[allow(unused_variables)] state: State<'_, NativeAppState>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = crate::windows_agent::ensure_sync_agent_running();
        let cfg = load_config();
        let allow_http = cfg!(debug_assertions);
        let fallback = crate::csp::build_default_server_url().or_else(|| {
            if allow_http {
                crate::csp::default_debug_server_url()
            } else {
                None
            }
        });
        let server_url =
            crate::csp::resolve_effective_server_origin(cfg.server_url.as_deref(), fallback, allow_http);
        let device_id = cfg.device_id.clone();
        if let (Some(srv), Some(dev)) = (server_url, device_id) {
            let applied = tauri::async_runtime::spawn_blocking(move || {
                crate::windows_agent::sync_pending_surfaces_from_gui(&srv, &dev)
            })
            .await
            .map_err(|e| format!("trigger_windows_sync_now join error: {e}"))??;
            return Ok(serde_json::json!({ "supported": true, "synced": true, "applied": applied }));
        }
        return Ok(serde_json::json!({ "supported": true, "synced": false, "applied": 0 }));
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "supported": false, "synced": false, "applied": 0 }))
    }
}

#[tauri::command]
fn get_native_config(state: State<'_, NativeAppState>) -> NativeIntegrationConfig {
    // Reload latest config from disk so updates made by the independent Windows --sync-agent
    // (such as active_temp_wallpaper or original_wallpaper_path) are immediately visible in UI.
    #[cfg(target_os = "windows")]
    {
        let fresh = load_config();
        if let Ok(mut guard) = state.config.lock() {
            *guard = fresh;
        }
    }
    let mut cfg = state.config.lock().expect("config lock").clone();
    if let Ok(actual) = get_autostart_enabled() {
        cfg.launch_on_startup = actual;
    }
    cfg
}

#[tauri::command]
fn update_native_config(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    next: NativeIntegrationConfig,
) -> Result<NativeIntegrationConfig, String> {
    #[cfg(target_os = "windows")]
    let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
        crate::windows_agent::sync_apply_mutex_name(),
        5_000,
    )
    .ok();

    // W-04: Reload disk config under mutex so GUI preference edits NEVER overwrite
    // `--sync-agent`'s `active_temp_wallpaper`, `original_wallpaper_path`, or `device_id`!
    #[cfg(target_os = "windows")]
    let disk_cfg = load_config();

    let mut updated = next;

    // Only write OS startup registry key when changed via explicit user consent.
    // Never allow update_native_config to bypass set_configured_server_url's logged-out guard.
    let (prev_autostart, prev_server_url) = {
        let cfg = state.config.lock().expect("config lock");
        (cfg.launch_on_startup, cfg.server_url.clone())
    };
    updated.server_url = prev_server_url;
    #[cfg(target_os = "windows")]
    {
        updated.active_temp_wallpaper = disk_cfg.active_temp_wallpaper;
        if disk_cfg.original_wallpaper_path.is_some() {
            updated.original_wallpaper_path = disk_cfg.original_wallpaper_path;
        }
        if disk_cfg.last_applied_wallpaper_path.is_some() {
            updated.last_applied_wallpaper_path = disk_cfg.last_applied_wallpaper_path;
        }
        if disk_cfg.device_id.is_some() {
            updated.device_id = disk_cfg.device_id;
        }
    }
    if updated.launch_on_startup != prev_autostart {
        let actual = set_autostart(updated.launch_on_startup)?;
        updated.launch_on_startup = actual;
    }

    save_config(&updated)?;

    #[cfg(desktop)]
    if let Some(overlay) = app.get_webview_window("sticky-overlay") {
        let _ = overlay.set_always_on_top(updated.sticky_overlay_always_on_top);
        position_overlay_window(&overlay, updated.sticky_overlay_corner);
        if !updated.sticky_overlay_enabled {
            let _ = overlay.hide();
        }
    }

    *state.config.lock().expect("config lock") = updated.clone();
    Ok(updated)
}

#[tauri::command]
fn get_monitors() -> Result<Vec<MonitorInfo>, String> {
    list_monitors()
}

#[tauri::command]
fn get_os_wallpaper() -> Result<Option<String>, String> {
    get_current_wallpaper()
}

fn is_valid_image_file(path: &str) -> bool {
    let p = PathBuf::from(path);
    if !p.exists() || !p.is_file() {
        return false;
    }
    match fs::read(&p) {
        Ok(bytes) => bytes.len() >= 16 && detect_image_extension_and_mime(&bytes).is_some(),
        Err(_) => false,
    }
}

fn copy_verified_to_originals(src_path: &PathBuf, prefix: &str) -> Result<String, String> {
    let bytes =
        fs::read(src_path).map_err(|e| format!("Failed reading original wallpaper source: {e}"))?;
    if bytes.len() < 16 {
        return Err("Original wallpaper file is empty or corrupt".into());
    }
    let (ext, _) = detect_image_extension_and_mime(&bytes)
        .ok_or_else(|| "Original wallpaper file is not a valid image".to_string())?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dst = originals_dir().join(format!("{prefix}-{ts}.{ext}"));
    fs::write(&dst, &bytes).map_err(|e| format!("Failed writing verified original backup: {e}"))?;
    Ok(dst.to_string_lossy().to_string())
}

#[tauri::command]
async fn apply_desktop_wallpaper(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    png_base64: String,
    pane_id: String,
    seq: u64,
    #[allow(unused_variables)] monitor_id: Option<String>,
    fit: Option<WallpaperFit>,
    #[allow(unused_variables)] target: Option<String>,
    #[allow(unused_variables)] is_temporary: Option<bool>,
) -> Result<ApplyWallpaperResult, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.trim())
        .map_err(|e| format!("Invalid PNG base64 payload: {e}"))?;

    // Strict PNG magic-byte verification inside native core as defense-in-depth
    if bytes.len() < 8 || bytes[..8] != [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Err("Refused non-PNG wallpaper payload".into());
    }

    let safe_pane = sanitize_id(&pane_id);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let prefix = format!("pane-{safe_pane}-");
    let target_file = wallpapers_dir().join(format!("{prefix}{seq}-{ts}.png"));
    fs::write(&target_file, &bytes)
        .map_err(|e| format!("Failed writing wallpaper PNG to disk: {e}"))?;

    let active_fit = fit.unwrap_or_else(|| state.config.lock().expect("config lock").wallpaper_fit);

    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let wall_target = target.unwrap_or_else(|| "both".to_string());
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "applyWallpaperBitmap",
                serde_json::json!({
                    "imagePath": target_file.to_string_lossy().to_string(),
                    "paneId": pane_id,
                    "seq": seq,
                    "target": wall_target,
                }),
            )
            .await
            .map_err(|e| format!("Android WallpaperManager error: {e}"))?;

        let method = resp
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("Android WallpaperManager")
            .to_string();
        let applied = resp
            .get("applied")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let path_str = target_file.to_string_lossy().to_string();

        {
            let mut cfg = state.config.lock().expect("config lock");
            cfg.last_applied_wallpaper_path = Some(path_str.clone());
            cfg.wallpaper_fit = active_fit;
            let _ = save_config(&cfg);
        }

        prune_old_wallpapers(&prefix, &target_file);
        return Ok(ApplyWallpaperResult {
            applied,
            path: path_str,
            monitor_id: None,
            fit: active_fit,
            method,
            previous_wallpaper_path: None,
        });
    }

    #[cfg(not(target_os = "android"))]
    {
        let temporary = is_temporary.unwrap_or(false);
        #[cfg(target_os = "windows")]
        let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
            crate::windows_agent::sync_apply_mutex_name(),
            10_000,
        )
        .ok();
        #[cfg(target_os = "windows")]
        {
            let fresh = load_config();
            if let Ok(mut guard) = state.config.lock() {
                *guard = fresh;
            }
        }
        let locked_or_fresh_original: Option<String> = if temporary {
            // Rules 1, 2, 3, 4, 5, 8:
            // - If a temporary wallpaper is ALREADY active: NEVER overwrite the locked original
            //   backup with the previous temporary wallpaper!
            // - If NO temporary wallpaper is active: capture the real current Windows wallpaper
            //   RIGHT NOW (handling external permanent changes made by the user in Windows).
            // - If NO verified original backup exists on disk, ABORT BEFORE overwriting!
            let (active_temp, existing_orig) = {
                let cfg = state.config.lock().expect("config lock");
                (
                    has_active_temp_wallpaper(&cfg),
                    cfg.original_wallpaper_path.clone(),
                )
            };
            let existing_valid = existing_orig
                .as_deref()
                .map(is_valid_image_file)
                .unwrap_or(false);

            match decide_temp_original_backup_plan(active_temp, existing_valid) {
                OriginalBackupPlan::ReuseLockedOriginal => existing_orig,
                OriginalBackupPlan::AbortMissingLockedOriginal => {
                    return Err(
                        "Cannot apply temporary wallpaper: original wallpaper backup is missing or unreadable. Restore or import your original wallpaper first."
                            .into(),
                    );
                }
                OriginalBackupPlan::CaptureFreshSystemOriginal => {
                    let current = get_current_wallpaper().ok().flatten();
                    let wall_dir_str = wallpapers_dir().to_string_lossy().to_lowercase();
                    let is_pane_temp_file = current
                        .as_deref()
                        .map(|p| p.to_lowercase().starts_with(&wall_dir_str))
                        .unwrap_or(false);

                    let fresh_backup: Result<String, String> = if !is_pane_temp_file {
                        #[cfg(target_os = "windows")]
                        {
                            crate::platform::windows::backup_original_wallpaper_verified(
                                current.as_deref(),
                                monitor_id.as_deref(),
                            )
                        }
                        #[cfg(not(target_os = "windows"))]
                        {
                            current
                                .as_deref()
                                .filter(|p| is_valid_image_file(p))
                                .map(|p| copy_verified_to_originals(&PathBuf::from(p), "desktop-original"))
                                .unwrap_or_else(|| Err("Unable to read current desktop wallpaper".into()))
                        }
                    } else if existing_valid {
                        // User's active wallpaper is a permanent Pane wallpaper they set themselves
                        Ok(existing_orig.clone().unwrap_or_default())
                    } else {
                        Err("Unable to verify original desktop wallpaper backup before applying temporary wallpaper.".into())
                    };

                    match fresh_backup {
                        Ok(verified_path) => Some(verified_path),
                        Err(e) => {
                            // Rule 8: If the user had already explicitly cached an original baseline, use it;
                            // otherwise NEVER overwrite their desktop without a verified backup!
                            if existing_valid {
                                existing_orig
                            } else {
                                return Err(e);
                            }
                        }
                    }
                }
            }
        } else {
            // Self-Audit H6 FIX: Incoming permanent friend Pane MUST NEVER overwrite the user's
            // saved original desktop wallpaper backup (`apply_desktop_original_wallpaper` is the
            // dedicated path for setting the user's own permanent original!). Capture the real OS
            // wallpaper ONCE if no valid original backup exists yet.
            let (active_temp, existing_orig) = {
                let cfg = state.config.lock().expect("config lock");
                (
                    has_active_temp_wallpaper(&cfg),
                    cfg.original_wallpaper_path.clone(),
                )
            };
            let existing_valid = existing_orig
                .as_deref()
                .map(is_valid_image_file)
                .unwrap_or(false);
            if !active_temp && !existing_valid {
                let current = get_current_wallpaper().ok().flatten();
                #[cfg(target_os = "windows")]
                {
                    crate::platform::windows::backup_original_wallpaper_verified(
                        current.as_deref(),
                        monitor_id.as_deref(),
                    )
                    .ok()
                }
                #[cfg(not(target_os = "windows"))]
                {
                    current
                        .as_deref()
                        .filter(|p| is_valid_image_file(p))
                        .and_then(|p| copy_verified_to_originals(&PathBuf::from(p), "desktop-original").ok())
                }
            } else {
                None
            }
        };

        let result = apply_wallpaper_file(&target_file, monitor_id.as_deref(), active_fit)?;

        {
            let mut cfg = state.config.lock().expect("config lock");
            if let Some(orig_path) = locked_or_fresh_original {
                cfg.original_wallpaper_path = Some(orig_path);
            }
            if !temporary {
                // Rule 5: User manually applied their own permanent wallpaper -> cancel any active temp revert
                cfg.active_temp_wallpaper = None;
            }
            cfg.last_applied_wallpaper_path = Some(result.path.clone());
            cfg.wallpaper_fit = active_fit;
            cfg.monitor_id = monitor_id;
            let _ = save_config(&cfg);
        }

        prune_old_wallpapers(&prefix, &target_file);
        Ok(result)
    }
}

#[tauri::command]
fn restore_original_wallpaper(
    app: AppHandle,
    state: State<'_, NativeAppState>,
    preserve_manual_change: Option<bool>,
) -> Result<ApplyWallpaperResult, String> {
    // W-10: Acquire cross-process apply mutex so `--sync-agent` cannot race mid-restore
    #[cfg(target_os = "windows")]
    let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
        crate::windows_agent::sync_apply_mutex_name(),
        5_000,
    )
    .ok();

    #[cfg(target_os = "windows")]
    {
        let fresh = load_config();
        if let Ok(mut guard) = state.config.lock() {
            *guard = fresh;
        }
    }
    let (original, applied_path, fit, restore_monitor_id, prev_temp_id) = {
        let cfg = state.config.lock().expect("config lock");
        let orig = cfg
            .active_temp_wallpaper
            .as_ref()
            .and_then(|t| t.original_local_path.clone())
            .or_else(|| cfg.original_wallpaper_path.clone());
        let app_p = cfg
            .active_temp_wallpaper
            .as_ref()
            .and_then(|t| t.applied_local_path.clone())
            .or_else(|| cfg.last_applied_wallpaper_path.clone());
        let tid = cfg.active_temp_wallpaper.as_ref().map(|t| t.id.clone());
        (orig, app_p, cfg.wallpaper_fit, cfg.monitor_id.clone(), tid)
    };
    if preserve_manual_change.unwrap_or(false) {
        #[cfg(target_os = "windows")]
        let observed = crate::platform::windows::get_active_desktop_wallpapers(
            restore_monitor_id.as_deref(),
        )
        .unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        let observed: Vec<Option<String>> = get_current_wallpaper()
            .ok()
            .map(|p| vec![p])
            .unwrap_or_default();
        if did_user_manually_change_desktop_wallpaper_for_paths(applied_path.as_deref(), &observed) {
            if let Some(tid) = prev_temp_id {
                {
                    let mut cfg = state.config.lock().expect("config lock");
                    if cfg.active_temp_wallpaper.as_ref().map(|t| t.id.as_str()) == Some(tid.as_str()) {
                        cfg.active_temp_wallpaper = None;
                        let _ = save_config(&cfg);
                    }
                }
                #[cfg(target_os = "windows")]
                crate::windows_agent::persist_pending_revert_ack(
                    crate::windows_agent::PendingRevertAck {
                        temp_wallpaper_id: tid.clone(),
                        reverted: true,
                        home_restored: false,
                        lock_restored: false,
                        error_message: Some(
                            "Kept your manually changed desktop wallpaper instead of overwriting it."
                                .into(),
                        ),
                    },
                );
                let _ = app.emit(
                    "pane:temp-wallpaper-reverted",
                    serde_json::json!({
                        "tempWallpaperId": tid,
                        "reverted": true,
                        "homeRestored": false,
                        "lockRestored": false,
                        "errorMessage": "Kept your manually changed desktop wallpaper instead of overwriting it.",
                    }),
                );
            }
            return Ok(ApplyWallpaperResult {
                applied: false,
                path: original.unwrap_or_default(),
                monitor_id: restore_monitor_id,
                fit,
                method: "Preserved user manual desktop wallpaper".into(),
                previous_wallpaper_path: None,
            });
        }
    }
    let Some(orig_path) = original else {
        return Err("No saved previous wallpaper to restore".into());
    };
    let res = apply_wallpaper_file(&PathBuf::from(orig_path), restore_monitor_id.as_deref(), fit)?;
    if let Some(tid) = prev_temp_id {
        {
            let mut cfg = state.config.lock().expect("config lock");
            if cfg.active_temp_wallpaper.as_ref().map(|t| t.id.as_str()) == Some(tid.as_str()) {
                cfg.active_temp_wallpaper = None;
                let _ = save_config(&cfg);
            }
        }
        #[cfg(target_os = "windows")]
        crate::windows_agent::persist_pending_revert_ack(
            crate::windows_agent::PendingRevertAck {
                temp_wallpaper_id: tid.clone(),
                reverted: true,
                home_restored: true,
                lock_restored: false,
                error_message: None,
            },
        );
        let _ = app.emit(
            "pane:temp-wallpaper-reverted",
            serde_json::json!({
                "tempWallpaperId": tid,
                "reverted": true,
                "homeRestored": true,
                "lockRestored": false,
                "errorMessage": serde_json::Value::Null,
            }),
        );
    }
    Ok(res)
}

#[tauri::command]
fn set_active_temp_wallpaper(
    state: State<'_, NativeAppState>,
    mut temp: NativeActiveTempWallpaper,
) -> Result<NativeActiveTempWallpaper, String> {
    #[cfg(target_os = "windows")]
    let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
        crate::windows_agent::sync_apply_mutex_name(),
        5_000,
    )
    .ok();
    #[cfg(target_os = "windows")]
    {
        let fresh = load_config();
        if let Ok(mut guard) = state.config.lock() {
            *guard = fresh;
        }
    }
    let mut cfg = state.config.lock().expect("config lock");
    // Rules 2, 3, 4: If an active temporary wallpaper is ALREADY locked on this device,
    // ALWAYS carry forward its pre-temporary `original_local_path` so sequential sends
    // can never replace the true original with a previous temporary wallpaper!
    let locked_path = cfg
        .active_temp_wallpaper
        .as_ref()
        .filter(|cur| !cur.kept_permanent)
        .and_then(|cur| cur.original_local_path.clone())
        .filter(|p| is_valid_image_file(p))
        .or_else(|| {
            cfg.original_wallpaper_path
                .clone()
                .filter(|p| is_valid_image_file(p))
        });

    if let Some(locked) = locked_path {
        temp.original_local_path = Some(locked);
    } else if temp.original_local_path.is_none() {
        temp.original_local_path = cfg.original_wallpaper_path.clone();
    }
    if temp.applied_local_path.is_none() {
        temp.applied_local_path = cfg.last_applied_wallpaper_path.clone();
    }
    cfg.active_temp_wallpaper = Some(temp.clone());
    save_config(&cfg)?;
    Ok(temp)
}

#[tauri::command]
fn clear_active_temp_wallpaper(
    state: State<'_, NativeAppState>,
    expected_id: Option<String>,
    mark_kept_permanent: Option<bool>,
    promote_to_original: Option<bool>,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
        crate::windows_agent::sync_apply_mutex_name(),
        5_000,
    )
    .ok();
    #[cfg(target_os = "windows")]
    {
        let fresh = load_config();
        if let Ok(mut guard) = state.config.lock() {
            *guard = fresh;
        }
    }
    let mut cfg = state.config.lock().expect("config lock");
    let matches = match (&cfg.active_temp_wallpaper, expected_id.as_deref()) {
        (Some(cur), Some(exp)) => cur.id == exp,
        (Some(_), None) => true,
        (None, _) => false,
    };
    if !matches {
        return Ok(false);
    }
    let keep = mark_kept_permanent.unwrap_or(false);
    let promote = promote_to_original.unwrap_or(keep);

    // Rule 6: When recipient chooses "Keep Permanent", promote the currently displayed wallpaper
    // into `originals/` as the NEW permanent original and clear active temp state so future
    // 24h reverts restore THIS newly kept wallpaper (never the old pre-keep original!).
    if promote {
        if let Some(last_path) = cfg.last_applied_wallpaper_path.clone() {
            if let Ok(promoted) =
                copy_verified_to_originals(&PathBuf::from(last_path), "permanent-kept")
            {
                cfg.original_wallpaper_path = Some(promoted);
            }
        }
        cfg.active_temp_wallpaper = None;
    } else if keep {
        if let Some(cur) = cfg.active_temp_wallpaper.as_mut() {
            cur.kept_permanent = true;
        }
    } else {
        cfg.active_temp_wallpaper = None;
    }
    save_config(&cfg)?;
    Ok(true)
}

fn detect_image_extension_and_mime(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(("png", "image/png"));
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(("jpg", "image/jpeg"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        return Some(("bmp", "image/bmp"));
    }
    None
}

#[tauri::command]
fn save_image_to_pictures(
    base64_data: String,
    file_name: Option<String>,
) -> Result<serde_json::Value, String> {
    let trimmed = base64_data
        .split_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(base64_data.as_str())
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid image base64 payload: {e}"))?;
    let (ext, _) = detect_image_extension_and_mime(&bytes)
        .ok_or_else(|| "Unsupported or invalid image payload".to_string())?;

    let target_dir = dirs::picture_dir()
        .map(|p| p.join("Pane"))
        .unwrap_or_else(|| app_data_dir().join("saved_wallpapers"));
    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed creating Pictures/Pane folder: {e}"))?;

    let safe_prefix = file_name
        .as_deref()
        .map(sanitize_id)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "pane-wallpaper".to_string());
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let final_name = format!("{safe_prefix}-{ts}.{ext}");
    let out_path = target_dir.join(&final_name);
    fs::write(&out_path, &bytes)
        .map_err(|e| format!("Failed saving image to Pictures: {e}"))?;

    Ok(serde_json::json!({
        "supported": true,
        "saved": true,
        "path": out_path.to_string_lossy().to_string(),
        "fileName": final_name,
        "method": "Windows Pictures\\Pane",
    }))
}

#[tauri::command]
fn read_local_wallpaper_base64(
    state: State<'_, NativeAppState>,
) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = state;
        return Ok(serde_json::json!({
            "available": false,
            "reason": "Mobile OS privacy restrictions prevent reading your existing system wallpaper directly. Import your wallpaper photo from Gallery instead.",
        }));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let candidate = {
            let cfg = state.config.lock().expect("config lock");
            cfg.original_wallpaper_path.clone()
        }
        .or_else(|| get_current_wallpaper().ok().flatten());

        let Some(path_str) = candidate else {
            return Ok(serde_json::json!({
                "available": false,
                "reason": "Could not locate an active local desktop wallpaper file. Choose an image file manually instead.",
            }));
        };
        let path = PathBuf::from(&path_str);
        if !path.exists() || !path.is_file() {
            return Ok(serde_json::json!({
                "available": false,
                "reason": "Current desktop wallpaper file is not directly readable. Choose an image file manually instead.",
            }));
        }
        let meta = fs::metadata(&path).map_err(|e| format!("Failed inspecting wallpaper: {e}"))?;
        if meta.len() == 0 || meta.len() > 10 * 1024 * 1024 {
            return Ok(serde_json::json!({
                "available": false,
                "reason": "Current desktop wallpaper exceeds the 10 MB import limit. Choose a smaller photo manually.",
            }));
        }
        let bytes = fs::read(&path).map_err(|e| format!("Failed reading wallpaper file: {e}"))?;
        let Some((_, mime)) = detect_image_extension_and_mime(&bytes) else {
            return Ok(serde_json::json!({
                "available": false,
                "reason": "Current desktop wallpaper format is not PNG/JPEG/WebP. Choose an image file manually.",
            }));
        };
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(serde_json::json!({
            "available": true,
            "base64": encoded,
            "mimeType": mime,
            "sourcePath": path_str,
        }))
    }
}

#[tauri::command]
fn cache_desktop_original_wallpaper(
    state: State<'_, NativeAppState>,
    base64_data: String,
    cancel_stale_revert: Option<bool>,
) -> Result<serde_json::Value, String> {
    let trimmed = base64_data
        .split_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(base64_data.as_str())
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid original wallpaper base64: {e}"))?;
    let (ext, _) = detect_image_extension_and_mime(&bytes)
        .ok_or_else(|| "Unsupported original wallpaper image format".to_string())?;

    let target = originals_dir().join(format!("original-shared-baseline.{ext}"));
    fs::write(&target, &bytes)
        .map_err(|e| format!("Failed writing original wallpaper baseline: {e}"))?;
    let path_str = target.to_string_lossy().to_string();

    {
        #[cfg(target_os = "windows")]
        let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
            crate::windows_agent::sync_apply_mutex_name(),
            5_000,
        )
        .ok();
        let mut cfg = state.config.lock().expect("config lock");
        #[cfg(target_os = "windows")]
        {
            *cfg = load_config();
        }
        cfg.original_wallpaper_path = Some(path_str.clone());
        if cancel_stale_revert.unwrap_or(false) {
            cfg.active_temp_wallpaper = None;
        }
        let _ = save_config(&cfg);
    }

    Ok(serde_json::json!({
        "supported": true,
        "cached": true,
        "path": path_str,
    }))
}

#[tauri::command]
fn apply_desktop_original_wallpaper(
    state: State<'_, NativeAppState>,
    base64_data: String,
    monitor_id: Option<String>,
    fit: Option<WallpaperFit>,
) -> Result<serde_json::Value, String> {
    let trimmed = base64_data
        .split_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(base64_data.as_str())
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid image payload: {e}"))?;
    let Some((ext, _)) = detect_image_extension_and_mime(&bytes) else {
        return Err("Unsupported wallpaper format (use PNG, JPEG, or WebP)".into());
    };
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dst = originals_dir().join(format!("permanent-original-{ts}.{ext}"));
    fs::write(&dst, &bytes).map_err(|e| format!("Failed saving local original wallpaper: {e}"))?;
    let path_str = dst.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
        crate::windows_agent::sync_apply_mutex_name(),
        10_000,
    )
    .ok();
    let (active_fit, effective_monitor) = {
        let mut cfg = state.config.lock().expect("config lock");
        #[cfg(target_os = "windows")]
        {
            *cfg = load_config();
        }
        (
            fit.unwrap_or(cfg.wallpaper_fit),
            monitor_id.or_else(|| cfg.monitor_id.clone()),
        )
    };

    let apply_res = apply_wallpaper_file(&dst, effective_monitor.as_deref(), active_fit)?;

    {
        let mut cfg = state.config.lock().expect("config lock");
        cfg.original_wallpaper_path = Some(path_str.clone());
        cfg.last_applied_wallpaper_path = Some(path_str.clone());
        cfg.active_temp_wallpaper = None;
        let _ = save_config(&cfg);
    }

    Ok(serde_json::json!({
        "supported": true,
        "cached": true,
        "applied": apply_res.applied,
        "homeApplied": apply_res.applied,
        "lockApplied": false,
        "path": path_str,
        "method": apply_res.method,
    }))
}

#[tauri::command]
async fn send_native_notification(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    title: String,
    body: String,
    category: String,
    dedup_key: Option<String>,
) -> Result<NotificationResult, String> {
    let cfg = state.config.lock().expect("config lock").clone();
    let allowed = cfg.notifications_enabled
        && match category.as_str() {
            "sticky" => cfg.notify_on_sticky_note,
            "wallpaper" => cfg.notify_on_wallpaper_update,
            _ => true,
        };

    #[cfg(target_os = "android")]
    {
        if !allowed {
            return Ok(NotificationResult {
                shown: false,
                deduplicated: false,
                suppressed_by_preference: true,
                backend: "preference-disabled".into(),
            });
        }
        if !state.notifications.should_dispatch(dedup_key.as_deref()) {
            return Ok(NotificationResult {
                shown: false,
                deduplicated: true,
                suppressed_by_preference: false,
                backend: "deduplicated".into(),
            });
        }
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "showNotification",
                serde_json::json!({
                    "title": title,
                    "body": body,
                    "category": category,
                    "dedupKey": dedup_key,
                }),
            )
            .await
            .map_err(|e| format!("Android notification error: {e}"))?;

        return Ok(NotificationResult {
            shown: resp.get("shown").and_then(|v| v.as_bool()).unwrap_or(false),
            deduplicated: false,
            suppressed_by_preference: false,
            backend: resp
                .get("backend")
                .and_then(|v| v.as_str())
                .unwrap_or("Android NotificationManager")
                .to_string(),
        });
    }

    #[cfg(not(target_os = "android"))]
    {
        state.notifications.notify(
            &title,
            &body,
            dedup_key.as_deref(),
            None,
            allowed,
        )
    }
}

#[tauri::command]
fn update_tray_status(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] state: State<'_, NativeAppState>,
    #[allow(unused_variables)] status_label: String,
    #[allow(unused_variables)] tooltip: String,
) {
    #[cfg(desktop)]
    {
        if let Some(tray) = app.tray_by_id("pane-tray") {
            let _ = tray.set_tooltip(Some(tooltip));
        }
        if let Some(item) = state.status_menu_item.lock().expect("status lock").as_ref() {
            let _ = item.set_text(status_label);
        }
    }
}

#[tauri::command]
fn show_sticky_overlay(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, NativeAppState>,
    note_json: Option<String>,
) -> Result<(), String> {
    if let Some(ref json) = note_json {
        *state.latest_sticky_json.lock().expect("sticky lock") = Some(json.clone());
    }

    // W-06: Ensure/create overlay window BEFORE emitting event so the first note event is never missed!
    #[cfg(desktop)]
    {
        let cfg = state.config.lock().expect("config lock").clone();
        let win = ensure_sticky_overlay_window(&app, &cfg)?;
        position_overlay_window(&win, cfg.sticky_overlay_corner);
        win.show().map_err(|e| format!("Failed showing overlay: {e}"))?;
    }

    if let Some(json) = note_json {
        let _ = app.emit("pane:sticky-overlay-note", json);
    }

    Ok(())
}

#[tauri::command]
fn get_latest_overlay_note(state: State<'_, NativeAppState>) -> Option<String> {
    state.latest_sticky_json.lock().expect("sticky lock").clone()
}

#[tauri::command]
fn clear_latest_overlay_note(state: State<'_, NativeAppState>) {
    *state.latest_sticky_json.lock().expect("sticky lock") = None;
}

#[tauri::command]
fn hide_sticky_overlay(#[allow(unused_variables)] app: AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    if let Some(win) = app.get_webview_window("sticky-overlay") {
        win.hide().map_err(|e| format!("Failed hiding overlay: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn open_main_to_pane(app: AppHandle, pane_id: Option<String>) -> Result<(), String> {
    #[cfg(desktop)]
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }
    if let Some(pid) = pane_id {
        let _ = app.emit("pane:open-pane", pid);
    }
    Ok(())
}

// --- Phase C: Android Native Surface, WallpaperManager, Sticky Widget & Background Sync Bridge ---

#[tauri::command]
async fn configure_android_sync(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] payload: AndroidSyncSessionPayload,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>("configureSyncSession", payload)
            .await
            .map_err(|e| format!("configureSyncSession failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn get_android_synced_tokens(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        let mut resp = bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getSyncedTokens",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("getSyncedTokens failed: {e}"))?;
        if let Some(obj) = resp.as_object_mut() {
            obj.remove("refreshToken");
        }
        return Ok(resp);
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn sync_android_trust_grants(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] grants_json: String,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "syncTrustGrants",
                serde_json::json!({ "grantsJson": grants_json }),
            )
            .await
            .map_err(|e| format!("syncTrustGrants failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn apply_android_wallpaper_surface(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] pane_id: String,
    #[allow(unused_variables)] target: String,
    #[allow(unused_variables)] surface_json: String,
    #[allow(unused_variables)] is_permanent_original: Option<bool>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "applyWallpaperSurface",
                serde_json::json!({
                    "paneId": pane_id,
                    "target": target,
                    "surfaceJson": surface_json,
                    "isPermanentOriginal": is_permanent_original.unwrap_or(false),
                }),
            )
            .await
            .map_err(|e| format!("applyWallpaperSurface failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android WallpaperManager surface rendering is only available on Android".into())
    }
}

#[tauri::command]
async fn refresh_android_sticky_widget(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] pane_id: String,
    #[allow(unused_variables)] surface_json: String,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "refreshStickyWidget",
                serde_json::json!({
                    "paneId": pane_id,
                    "surfaceJson": surface_json,
                }),
            )
            .await
            .map_err(|e| format!("refreshStickyWidget failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn set_android_lan_service(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] enabled: bool,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "setLanBackgroundService",
                serde_json::json!({ "enabled": enabled }),
            )
            .await
            .map_err(|e| format!("setLanBackgroundService failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android LAN background service is only available on Android".into())
    }
}

#[tauri::command]
async fn trigger_android_sync_now(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] pane_id: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "triggerSyncNow",
                serde_json::json!({ "paneId": pane_id }),
            )
            .await
            .map_err(|e| format!("triggerSyncNow failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn get_android_fcm_status(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getFcmTokenStatus",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("getFcmTokenStatus failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn get_android_sync_status(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getAndroidSyncStatus",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("getAndroidSyncStatus failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn request_pin_android_widget(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "requestPinStickyWidget",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("requestPinStickyWidget failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android Home Screen widgets are only available on Android".into())
    }
}

#[tauri::command]
async fn open_android_battery_settings(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "openBatteryOptimizationSettings",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("openBatteryOptimizationSettings failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Battery optimization settings are only available on Android".into())
    }
}

#[tauri::command]
async fn request_android_notification_permission(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "requestNotificationPermission",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("requestNotificationPermission failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "granted": true, "supported": false }))
    }
}

#[tauri::command]
async fn capture_android_camera_photo(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] facing: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "captureCameraPhoto",
                serde_json::json!({ "facing": facing.unwrap_or_else(|| "back".to_string()) }),
            )
            .await
            .map_err(|e| format!("captureCameraPhoto failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false, "status": "unsupported" }))
    }
}

#[tauri::command]
async fn save_android_gallery_image(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] base64: String,
    #[allow(unused_variables)] mime_type: String,
    #[allow(unused_variables)] file_name: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "saveImageToGallery",
                serde_json::json!({
                    "base64": base64,
                    "mimeType": mime_type,
                    "fileName": file_name,
                }),
            )
            .await
            .map_err(|e| format!("saveImageToGallery failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false, "saved": false }))
    }
}

#[tauri::command]
async fn get_android_temp_wallpaper_state(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getTempWallpaperState",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("getTempWallpaperState failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn keep_android_temp_permanent(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] temp_wallpaper_id: String,
    #[allow(unused_variables)] new_original_asset_id: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "keepTempWallpaperPermanent",
                serde_json::json!({
                    "tempWallpaperId": temp_wallpaper_id,
                    "newOriginalAssetId": new_original_asset_id,
                }),
            )
            .await
            .map_err(|e| format!("keepTempWallpaperPermanent failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false }))
    }
}

#[tauri::command]
async fn revert_android_temp_now(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] temp_wallpaper_id: Option<String>,
    #[allow(unused_variables)] original_asset_id: Option<String>,
    #[allow(unused_variables)] target: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "revertTempWallpaperNow",
                serde_json::json!({
                    "tempWallpaperId": temp_wallpaper_id,
                    "originalAssetId": original_asset_id,
                    "target": target.unwrap_or_else(|| "both".to_string()),
                }),
            )
            .await
            .map_err(|e| format!("revertTempWallpaperNow failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false, "reverted": false }))
    }
}

#[tauri::command]
async fn get_android_local_original_status(
    #[allow(unused_variables)] app: AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "getLocalOriginalStatus",
                serde_json::json!({}),
            )
            .await
            .map_err(|e| format!("getLocalOriginalStatus failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({
            "supported": false,
            "hasHomeOriginal": false,
            "hasLockOriginal": false,
            "waitingForOriginal": false,
        }))
    }
}

#[tauri::command]
async fn cache_android_original_wallpaper(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] asset_id: String,
    #[allow(unused_variables)] base64: String,
    #[allow(unused_variables)] cancel_stale_revert: Option<bool>,
    #[allow(unused_variables)] target: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "cacheOriginalWallpaper",
                serde_json::json!({
                    "assetId": asset_id,
                    "base64": base64,
                    "cancelStaleRevert": cancel_stale_revert.unwrap_or(false),
                    "target": target.unwrap_or_else(|| "both".to_string()),
                }),
            )
            .await
            .map_err(|e| format!("cacheOriginalWallpaper failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false, "cached": false }))
    }
}

#[tauri::command]
async fn apply_android_original_wallpaper(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] asset_id: String,
    #[allow(unused_variables)] base64: String,
    #[allow(unused_variables)] target: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "applyOriginalWallpaperBase64",
                serde_json::json!({
                    "assetId": asset_id,
                    "base64": base64,
                    "target": target.unwrap_or_else(|| "both".to_string()),
                }),
            )
            .await
            .map_err(|e| format!("applyOriginalWallpaperBase64 failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({
            "supported": false,
            "cached": false,
            "applied": false,
            "homeApplied": false,
            "lockApplied": false,
        }))
    }
}

#[tauri::command]
async fn set_android_system_bar_theme(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] is_light: bool,
    #[allow(unused_variables)] background_color: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let bridge = app
            .try_state::<AndroidBridge>()
            .ok_or_else(|| "Android native plugin bridge is not initialized".to_string())?;
        return bridge
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "setSystemBarTheme",
                serde_json::json!({
                    "isLight": is_light,
                    "backgroundColor": background_color,
                }),
            )
            .await
            .map_err(|e| format!("setSystemBarTheme failed: {e}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(serde_json::json!({ "supported": false, "applied": false }))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    let start_in_background = std::env::args().any(|arg| arg == "--background");
    let app_state = NativeAppState::new();

    let builder = tauri::Builder::default().manage(app_state);

    #[cfg(target_os = "android")]
    let builder = builder.plugin(init_android_bridge());

    builder
        .setup(move |app| {
            #[cfg(target_os = "android")]
            {
                if let Ok(local_dir) = app.path().app_local_data_dir() {
                    crate::config::set_app_data_dir(local_dir);
                    let reloaded = load_config();
                    *app.state::<NativeAppState>().config.lock().expect("config lock") = reloaded;
                }
            }

            // Build the primary window programmatically after native config is loaded so its
            // VERY FIRST HTML load carries the exact dynamic production CSP for the configured server.
            let csp_handle = app.handle().clone();
            let mut main_builder = if let Some(win_cfg) = app.config().app.windows.first() {
                WebviewWindowBuilder::from_config(app.handle(), win_cfg)?
            } else {
                WebviewWindowBuilder::new(app.handle(), "main", WebviewUrl::App("index.html".into()))
            };
            // WIN-C3 FIX: Isolate debug WebView2 EBWebView localStorage away from installed production app!
            #[cfg(all(target_os = "windows", debug_assertions))]
            if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
                .map(|v| v.is_empty())
                .unwrap_or(true)
            {
                main_builder = main_builder.data_directory(crate::config::app_data_dir().join("webview2"));
            }
            let _main_window = main_builder
                .on_web_resource_request(move |_req, resp| {
                    inject_dynamic_csp_for_response(&csp_handle, resp);
                })
                .build()?;

            #[cfg(desktop)]
            {
                let handle = app.handle().clone();

                // Build native System Tray with connection status and quick actions
                let status_item = MenuItem::with_id(
                    &handle,
                    "status",
                    "Pane · Starting…",
                    false,
                    None::<&str>,
                )?;
                let open_item =
                    MenuItem::with_id(&handle, "open", "Open Pane", true, None::<&str>)?;
                let sticky_item = MenuItem::with_id(
                    &handle,
                    "sticky",
                    "Show / Hide Sticky Note",
                    true,
                    None::<&str>,
                )?;
                let sync_item =
                    MenuItem::with_id(&handle, "sync", "Sync Now", true, None::<&str>)?;
                let restore_item = MenuItem::with_id(
                    &handle,
                    "restore_wall",
                    "Restore Original Wallpaper",
                    true,
                    None::<&str>,
                )?;
                let quit_item =
                    MenuItem::with_id(&handle, "quit", "Quit Pane", true, None::<&str>)?;

                let tray_menu = Menu::with_items(
                    &handle,
                    &[
                        &status_item,
                        &open_item,
                        &sticky_item,
                        &sync_item,
                        &restore_item,
                        &quit_item,
                    ],
                )?;

                {
                    let state = handle.state::<NativeAppState>();
                    *state.status_menu_item.lock().expect("status lock") = Some(status_item);
                }

                let mut tray_builder = TrayIconBuilder::with_id("pane-tray")
                    .tooltip("Pane — Shared Interactive Screen")
                    .menu(&tray_menu);
                if let Some(icon) = app.default_window_icon().cloned() {
                    tray_builder = tray_builder.icon(icon);
                }

                let _tray = tray_builder
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "open" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                        "sticky" => {
                            if let Some(win) = app.get_webview_window("sticky-overlay") {
                                if win.is_visible().unwrap_or(false) {
                                    let _ = win.hide();
                                } else {
                                    let _ = win.show();
                                }
                            } else {
                                let cfg = app
                                    .state::<NativeAppState>()
                                    .config
                                    .lock()
                                    .expect("cfg")
                                    .clone();
                                if let Ok(win) = ensure_sticky_overlay_window(app, &cfg) {
                                    let _ = win.show();
                                }
                            }
                        }
                        "sync" => {
                            #[cfg(target_os = "windows")]
                            {
                                std::thread::spawn(|| {
                                    let _ = crate::windows_agent::ensure_sync_agent_running();
                                    let cfg = load_config();
                                    let allow_http = cfg!(debug_assertions);
                                    let fallback = crate::csp::build_default_server_url().or_else(|| {
                                        if allow_http {
                                            crate::csp::default_debug_server_url()
                                        } else {
                                            None
                                        }
                                    });
                                    if let (Some(srv), Some(dev)) = (
                                        crate::csp::resolve_effective_server_origin(
                                            cfg.server_url.as_deref(),
                                            fallback,
                                            allow_http,
                                        ),
                                        cfg.device_id,
                                    ) {
                                        let _ = crate::windows_agent::sync_pending_surfaces_from_gui(&srv, &dev);
                                    }
                                });
                            }
                            #[cfg(not(target_os = "windows"))]
                            let _ = app.emit("pane:tray-sync-now", ());
                        }
                        "restore_wall" => {
                            // W-04: Reload disk config under mutex so Tray Restore sees wallpapers applied by `--sync-agent`
                            #[cfg(target_os = "windows")]
                            let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
                                crate::windows_agent::sync_apply_mutex_name(),
                                5_000,
                            )
                            .ok();
                            let state = app.state::<NativeAppState>();
                            #[cfg(target_os = "windows")]
                            {
                                let fresh = load_config();
                                if let Ok(mut guard) = state.config.lock() {
                                    *guard = fresh;
                                }
                            }
                            let (orig, fit, mon_id, prev_temp_id) = {
                                let c = state.config.lock().expect("cfg");
                                let orig_p = c
                                    .active_temp_wallpaper
                                    .as_ref()
                                    .and_then(|t| t.original_local_path.clone())
                                    .or_else(|| c.original_wallpaper_path.clone());
                                let tid = c.active_temp_wallpaper.as_ref().map(|t| t.id.clone());
                                (orig_p, c.wallpaper_fit, c.monitor_id.clone(), tid)
                            };
                            if let Some(path) = orig {
                                if apply_wallpaper_file(&PathBuf::from(path), mon_id.as_deref(), fit).is_ok() {
                                    if let Some(tid) = prev_temp_id {
                                        {
                                            let mut c = state.config.lock().expect("cfg");
                                            if c.active_temp_wallpaper
                                                .as_ref()
                                                .map(|t| t.id.as_str())
                                                == Some(tid.as_str())
                                            {
                                                c.active_temp_wallpaper = None;
                                                let _ = save_config(&c);
                                            }
                                        }
                                        #[cfg(target_os = "windows")]
                                        crate::windows_agent::persist_pending_revert_ack(
                                            crate::windows_agent::PendingRevertAck {
                                                temp_wallpaper_id: tid.clone(),
                                                reverted: true,
                                                home_restored: true,
                                                lock_restored: false,
                                                error_message: None,
                                            },
                                        );
                                        let _ = app.emit(
                                            "pane:temp-wallpaper-reverted",
                                            serde_json::json!({
                                                "tempWallpaperId": tid,
                                                "reverted": true,
                                                "homeRestored": true,
                                                "lockRestored": false,
                                                "errorMessage": serde_json::Value::Null,
                                            }),
                                        );
                                    }
                                }
                            }
                        }
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    })
                    .build(app)?;

                // Ensure independent headless Windows background sync agent is launched on startup
                #[cfg(target_os = "windows")]
                {
                    let _ = crate::windows_agent::ensure_sync_agent_running();
                }

                // Main window: support --background launch & minimize-to-tray on close
                if let Some(main_win) = app.get_webview_window("main") {
                    if start_in_background {
                        let _ = main_win.hide();
                    }

                    let app_handle = handle.clone();
                    let main_clone = main_win.clone();
                    main_win.on_window_event(move |event| {
                        if let WindowEvent::CloseRequested { api, .. } = event {
                            // Guarantee independent Windows background sync agent stays running
                            // after the main window is closed or hidden.
                            #[cfg(target_os = "windows")]
                            {
                                let _ = crate::windows_agent::ensure_sync_agent_running();
                            }
                            let minimize = app_handle
                                .state::<NativeAppState>()
                                .config
                                .lock()
                                .expect("cfg")
                                .minimize_to_tray_on_close;
                            if minimize {
                                api.prevent_close();
                                let _ = main_clone.hide();
                            }
                        }
                    });
                }

                // Persistent desktop 24-hour temporary wallpaper revert watchdog.
                // D-08: Yields cleanly when the independent Windows `--sync-agent` process is active
                // (preventing duplicate/competing reverts), and otherwise coordinates via disk reload
                // + cross-process mutex without dropping active state on transient Win32 errors.
                let watchdog_handle = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(2));
                    loop {
                        #[cfg(target_os = "windows")]
                        if crate::windows_agent::is_sync_agent_running() {
                            std::thread::sleep(Duration::from_secs(30));
                            continue;
                        }

                        #[cfg(target_os = "windows")]
                        let _win_lock = crate::windows_http::WindowsNamedMutexGuard::acquire(
                            crate::windows_agent::sync_apply_mutex_name(),
                            5_000,
                        )
                        .ok();

                        let now_ms = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        let due_task = {
                            let disk_cfg = load_config();
                            let state = watchdog_handle.state::<NativeAppState>();
                            let mut cfg = state.config.lock().expect("cfg");
                            *cfg = disk_cfg;
                            if should_trigger_local_revert(&cfg.active_temp_wallpaper, now_ms) {
                                cfg.active_temp_wallpaper.clone().map(|t| {
                                    let orig = t
                                        .original_local_path
                                        .clone()
                                        .or_else(|| cfg.original_wallpaper_path.clone());
                                    let applied = t
                                        .applied_local_path
                                        .clone()
                                        .or_else(|| cfg.last_applied_wallpaper_path.clone());
                                    (
                                        t,
                                        orig,
                                        applied,
                                        cfg.wallpaper_fit,
                                        cfg.monitor_id.clone(),
                                        cfg.notifications_enabled && cfg.notify_on_wallpaper_update,
                                    )
                                })
                            } else {
                                None
                            }
                        };

                        if let Some((active, orig_path, applied_path, fit, mon_id, allow_notif)) = due_task {
                            #[cfg(target_os = "windows")]
                            let observed_walls = crate::platform::windows::get_active_desktop_wallpapers(
                                mon_id.as_deref(),
                            )
                            .unwrap_or_default();
                            #[cfg(not(target_os = "windows"))]
                            let observed_walls: Vec<Option<String>> = get_current_wallpaper()
                                .ok()
                                .map(|p| vec![p])
                                .unwrap_or_default();

                            if did_user_manually_change_desktop_wallpaper_for_paths(
                                applied_path.as_deref(),
                                &observed_walls,
                            ) {
                                let skip_msg =
                                    "Kept your manually changed desktop wallpaper instead of overwriting it."
                                        .to_string();
                                {
                                    let state = watchdog_handle.state::<NativeAppState>();
                                    let mut cfg = state.config.lock().expect("cfg");
                                    if cfg.active_temp_wallpaper.as_ref().map(|t| t.id.as_str())
                                        == Some(active.id.as_str())
                                    {
                                        cfg.active_temp_wallpaper = None;
                                        let _ = save_config(&cfg);
                                    }
                                }
                                #[cfg(target_os = "windows")]
                                crate::windows_agent::persist_pending_revert_ack(
                                    crate::windows_agent::PendingRevertAck {
                                        temp_wallpaper_id: active.id.clone(),
                                        reverted: true,
                                        home_restored: false,
                                        lock_restored: false,
                                        error_message: Some(skip_msg.clone()),
                                    },
                                );
                                let _ = watchdog_handle.emit(
                                    "pane:temp-wallpaper-reverted",
                                    serde_json::json!({
                                        "tempWallpaperId": active.id,
                                        "reverted": true,
                                        "homeRestored": false,
                                        "lockRestored": false,
                                        "errorMessage": skip_msg,
                                    }),
                                );
                                #[cfg(target_os = "windows")]
                                drop(_win_lock);
                                std::thread::sleep(Duration::from_secs(30));
                                continue;
                            }

                            let orig_exists = orig_path
                                .as_deref()
                                .map(|p| PathBuf::from(p).exists())
                                .unwrap_or(false);
                            let (reverted, err_msg) = match orig_path {
                                Some(p) if PathBuf::from(&p).exists() => {
                                    match apply_wallpaper_file(&PathBuf::from(p), mon_id.as_deref(), fit) {
                                        Ok(_) => (true, None),
                                        Err(e) => (false, Some(e)),
                                    }
                                }
                                _ => (
                                    false,
                                    Some("No original desktop wallpaper backup found to restore".to_string()),
                                ),
                            };

                            // Keep active_temp_wallpaper on transient Win32 failure when backup exists
                            // so the watchdog retries automatically instead of losing the restore.
                            let should_clear_active = reverted || !orig_exists;
                            {
                                let state = watchdog_handle.state::<NativeAppState>();
                                let mut cfg = state.config.lock().expect("cfg");
                                if should_clear_active
                                    && cfg.active_temp_wallpaper.as_ref().map(|t| t.id.as_str())
                                        == Some(active.id.as_str())
                                {
                                    cfg.active_temp_wallpaper = None;
                                    let _ = save_config(&cfg);
                                }
                                if allow_notif {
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
                                        err_msg.clone().unwrap_or_else(|| {
                                            "Temporary wallpaper expired; please re-apply your wallpaper.".to_string()
                                        })
                                    };
                                    let _ = state.notifications.notify(
                                        title,
                                        &body,
                                        Some(&format!("temp-reverted:{}", active.id)),
                                        None,
                                        true,
                                    );
                                }
                            }

                            #[cfg(target_os = "windows")]
                            crate::windows_agent::persist_pending_revert_ack(
                                crate::windows_agent::PendingRevertAck {
                                    temp_wallpaper_id: active.id.clone(),
                                    reverted,
                                    home_restored: reverted,
                                    lock_restored: false,
                                    error_message: err_msg.clone(),
                                },
                            );

                            let _ = watchdog_handle.emit(
                                "pane:temp-wallpaper-reverted",
                                serde_json::json!({
                                    "tempWallpaperId": active.id,
                                    "reverted": reverted,
                                    "homeRestored": reverted,
                                    "lockRestored": false,
                                    "errorMessage": err_msg,
                                }),
                            );
                        }

                        #[cfg(target_os = "windows")]
                        drop(_win_lock);

                        std::thread::sleep(Duration::from_secs(30));
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_platform_capabilities,
            get_runtime_server_policy,
            get_configured_server_url,
            bootstrap_initial_server_url,
            set_configured_server_url,
            save_secure_auth_tokens,
            load_secure_auth_tokens,
            clear_secure_auth_tokens,
            logout_native_session,
            refresh_native_auth_tokens,
            get_or_create_native_device_id,
            get_windows_sync_agent_status,
            ensure_windows_sync_agent,
            trigger_windows_sync_now,
            get_native_config,
            update_native_config,
            get_monitors,
            get_os_wallpaper,
            apply_desktop_wallpaper,
            restore_original_wallpaper,
            set_active_temp_wallpaper,
            clear_active_temp_wallpaper,
            save_image_to_pictures,
            read_local_wallpaper_base64,
            cache_desktop_original_wallpaper,
            apply_desktop_original_wallpaper,
            send_native_notification,
            update_tray_status,
            show_sticky_overlay,
            get_latest_overlay_note,
            clear_latest_overlay_note,
            hide_sticky_overlay,
            open_main_to_pane,
            configure_android_sync,
            get_android_synced_tokens,
            get_android_fcm_status,
            sync_android_trust_grants,
            apply_android_wallpaper_surface,
            refresh_android_sticky_widget,
            set_android_lan_service,
            trigger_android_sync_now,
            get_android_sync_status,
            request_pin_android_widget,
            open_android_battery_settings,
            request_android_notification_permission,
            capture_android_camera_photo,
            save_android_gallery_image,
            get_android_temp_wallpaper_state,
            keep_android_temp_permanent,
            revert_android_temp_now,
            get_android_local_original_status,
            cache_android_original_wallpaper,
            apply_android_original_wallpaper,
            set_android_system_bar_theme,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pane native shell");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_honest_native_capabilities() {
        let caps = build_platform_capabilities();
        assert_eq!(caps.runtime, "tauri-native");
        assert_eq!(caps.app_version, "0.1.0");
        #[cfg(target_os = "windows")]
        {
            assert_eq!(caps.os, "windows");
            assert!(caps.can_set_desktop_wallpaper);
            assert!(caps.can_show_system_tray);
            assert!(caps.can_show_native_notifications);
            assert!(!caps.can_set_lock_wallpaper);
        }
        #[cfg(target_os = "android")]
        {
            assert_eq!(caps.os, "android");
            assert!(caps.can_set_home_wallpaper);
            assert!(caps.can_set_lock_wallpaper);
            assert!(caps.can_provide_widgets);
            assert!(!caps.can_show_system_tray);
        }
    }

    #[test]
    fn enforces_logged_out_server_switch_and_vault_availability_policy() {
        // Active tokens -> MUST reject switching servers (blocks XSS session pivoting)
        let active_err = validate_server_switch(
            Some("https://new.pane.example.com"),
            false,
            true,
            false,
        );
        assert!(active_err.is_err());

        // Temporarily unavailable vault -> MUST reject (cannot verify logged-out state or wipe unreadable vault)
        let unavail_err = validate_server_switch(
            Some("https://new.pane.example.com"),
            false,
            false,
            true,
        );
        assert!(unavail_err.is_err());

        // Logged out + release -> allows Cloudflare tunnel, custom domain, custom port; rejects HTTP
        assert_eq!(
            validate_server_switch(
                Some("https://demo-tunnel.trycloudflare.com/"),
                false,
                false,
                false
            )
            .unwrap(),
            Some("https://demo-tunnel.trycloudflare.com".to_string())
        );
        assert_eq!(
            validate_server_switch(
                Some("https://pane.custom.se:8443/api"),
                false,
                false,
                false
            )
            .unwrap(),
            Some("https://pane.custom.se:8443".to_string())
        );
        assert!(validate_server_switch(
            Some("http://192.168.3.2:4000"),
            false,
            false,
            false
        )
        .is_err());

        // Logged out + reset to None -> allowed
        assert_eq!(
            validate_server_switch(None, false, false, false).unwrap(),
            None
        );
    }

    #[test]
    fn rewrites_response_csp_for_debug_lan_test_and_enforces_https_in_release() {
        let base_csp = "default-src 'self'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost; object-src 'none'";

        // Debug custom-protocol build (e.g. Android Pane Test APK against http://192.168.3.2:4100)
        let mut debug_resp = tauri::http::Response::builder()
            .header("Content-Security-Policy", base_csp)
            .body(Cow::Borrowed(&b"<html></html>"[..]))
            .unwrap();
        rewrite_response_csp_headers(&mut debug_resp, Some("http://192.168.3.2:4100"), true);
        let debug_csp = debug_resp
            .headers()
            .get("Content-Security-Policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(debug_csp.contains("http://192.168.3.2:4100 ws://192.168.3.2:4100"));
        assert!(!debug_csp.contains(" http: "));
        assert_eq!(
            debug_resp.headers().get("Cache-Control").unwrap().to_str().unwrap(),
            "no-store"
        );

        // Release build MUST STILL refuse cleartext HTTP origins
        let mut release_resp = tauri::http::Response::builder()
            .header("Content-Security-Policy", base_csp)
            .body(Cow::Borrowed(&b"<html></html>"[..]))
            .unwrap();
        rewrite_response_csp_headers(&mut release_resp, Some("http://192.168.3.2:4100"), false);
        let release_csp = release_resp
            .headers()
            .get("Content-Security-Policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(!release_csp.contains("192.168.3.2"));
        assert!(!release_csp.contains("ws://"));
    }

    #[test]
    fn validates_magic_bytes_for_saved_gallery_and_original_wallpapers() {
        assert_eq!(
            detect_image_extension_and_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            Some(("png", "image/png"))
        );
        assert_eq!(
            detect_image_extension_and_mime(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some(("jpg", "image/jpeg"))
        );
        assert_eq!(
            detect_image_extension_and_mime(b"RIFF\x00\x00\x00\x00WEBP"),
            Some(("webp", "image/webp"))
        );
        assert_eq!(detect_image_extension_and_mime(b"<svg></svg>"), None);
        assert_eq!(detect_image_extension_and_mime(b"not-an-image"), None);
    }

    #[test]
    fn enforces_original_wallpaper_backup_locking_across_sequential_temp_sends() {
        // Rule 1 & 5: No active temp wallpaper -> always capture fresh real OS wallpaper
        assert_eq!(
            decide_temp_original_backup_plan(false, false),
            OriginalBackupPlan::CaptureFreshSystemOriginal
        );
        assert_eq!(
            decide_temp_original_backup_plan(false, true),
            OriginalBackupPlan::CaptureFreshSystemOriginal
        );

        // Rules 2, 3, 4: Active temp wallpaper + valid locked original -> MUST reuse locked original
        // (NEVER overwrite original with Anna's temp wallpaper when Bob sends next!)
        assert_eq!(
            decide_temp_original_backup_plan(true, true),
            OriginalBackupPlan::ReuseLockedOriginal
        );

        // Rule 8: Active temp wallpaper + missing/corrupt original backup -> MUST abort rather than
        // capturing the active temp wallpaper as the "original"!
        assert_eq!(
            decide_temp_original_backup_plan(true, false),
            OriginalBackupPlan::AbortMissingLockedOriginal
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn self_audit_cycle2_pins_windows_auth_requests_to_stored_session_origin() {
        // Matching origin -> accepted
        assert_eq!(
            resolve_pinned_windows_session_server_url(
                Some("https://pane.example.com"),
                Some("https://pane.example.com/extra"),
            )
            .unwrap(),
            "https://pane.example.com"
        );
        // Omitted candidate -> uses pinned stored origin
        assert_eq!(
            resolve_pinned_windows_session_server_url(Some("https://pane.example.com"), None)
                .unwrap(),
            "https://pane.example.com"
        );
        // Foreign attacker HTTPS origin -> MUST be rejected so DPAPI tokens cannot be exfiltrated!
        assert!(resolve_pinned_windows_session_server_url(
            Some("https://pane.example.com"),
            Some("https://attacker.evil.example"),
        )
        .is_err());
    }
}
