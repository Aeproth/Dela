//! Native Windows WinHTTP (HTTP/HTTPS + RFC 6455 WebSocket) and cross-process
//! named-mutex utilities used by both the Windows DPAPI auth-refresh serializer
//! and the independent headless Windows background sync agent (`--sync-agent`).

use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

use url::Url;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0,
};
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetOption, WinHttpSetTimeouts, WinHttpWebSocketCompleteUpgrade,
    WinHttpWebSocketReceive, WinHttpWebSocketSend, WinHttpWebSocketShutdown,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_OPEN_REQUEST_FLAGS,
    WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    WINHTTP_WEB_SOCKET_BUFFER_TYPE, WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE,
    WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
};
use windows::Win32::System::Threading::{
    CreateMutexW, OpenMutexW, ReleaseMutex, WaitForSingleObject,
};

const SYNCHRONIZE_RIGHT: u32 = 0x0010_0000;

const MAX_RESPONSE_BYTES: usize = 24 * 1024 * 1024; // 24 MiB safety cap
const USER_AGENT: &str = "PaneDesktopAgent/0.1";

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn to_wide_no_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().collect()
}

/// Cross-process Windows Named Mutex guard with RAII release and handle close.
pub struct WindowsNamedMutexGuard {
    handle: HANDLE,
    locked: bool,
}

unsafe impl Send for WindowsNamedMutexGuard {}

impl WindowsNamedMutexGuard {
    /// Creates or opens a named Windows mutex and blocks up to `timeout_ms` to acquire ownership.
    pub fn acquire(name: &str, timeout_ms: u32) -> Result<Self, String> {
        let wide = to_wide_null(name);
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(wide.as_ptr())) }
            .map_err(|e| format!("CreateMutexW({name}) failed: {e}"))?;
        if handle.is_invalid() {
            return Err(format!("CreateMutexW({name}) returned invalid handle"));
        }

        let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
        if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
            Ok(Self {
                handle,
                locked: true,
            })
        } else {
            unsafe {
                let _ = CloseHandle(handle);
            }
            Err(format!("Timed out waiting for mutex {name} (code {:?})", wait))
        }
    }

    /// Tries to acquire a single-instance named mutex without blocking.
    /// Returns `Ok(None)` if another process already holds the mutex.
    pub fn try_acquire_single_instance(name: &str) -> Result<Option<Self>, String> {
        let wide = to_wide_null(name);
        let handle = unsafe { CreateMutexW(None, true, PCWSTR(wide.as_ptr())) }
            .map_err(|e| format!("CreateMutexW({name}) failed: {e}"))?;
        if handle.is_invalid() {
            return Err(format!("CreateMutexW({name}) returned invalid handle"));
        }

        let last_err = unsafe { GetLastError() };
        if last_err == ERROR_ALREADY_EXISTS {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return Ok(None);
        }

        Ok(Some(Self {
            handle,
            locked: true,
        }))
    }

    /// Read-only probe checking whether another process currently holds a named mutex
    /// without ever creating or hijacking single-instance ownership.
    pub fn is_named_mutex_present(name: &str) -> bool {
        let wide = to_wide_null(name);
        match unsafe {
            OpenMutexW(
                windows::Win32::System::Threading::SYNCHRONIZATION_ACCESS_RIGHTS(SYNCHRONIZE_RIGHT),
                false,
                PCWSTR(wide.as_ptr()),
            )
        } {
            Ok(handle) if !handle.is_invalid() => {
                unsafe {
                    let _ = CloseHandle(handle);
                }
                true
            }
            _ => false,
        }
    }
}

impl Drop for WindowsNamedMutexGuard {
    fn drop(&mut self) {
        unsafe {
            if self.locked {
                let _ = ReleaseMutex(self.handle);
            }
            let _ = CloseHandle(self.handle);
        }
    }
}

struct WinHttpHandle(*mut c_void);

unsafe impl Send for WinHttpHandle {}
unsafe impl Sync for WinHttpHandle {}

impl WinHttpHandle {
    fn new(ptr: *mut c_void, label: &str) -> Result<Self, String> {
        if ptr.is_null() {
            let err = unsafe { GetLastError() };
            return Err(format!("{label} failed (Win32 error {})", err.0));
        }
        Ok(Self(ptr))
    }
}

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

fn validate_endpoint_scheme(url: &Url, allow_ws: bool) -> Result<bool, String> {
    let allow_cleartext = cfg!(debug_assertions);
    let scheme = url.scheme().to_ascii_lowercase();
    let is_secure = match (scheme.as_str(), allow_ws) {
        ("https", false) => true,
        ("http", false) => false,
        ("wss", true) => true,
        ("ws", true) => false,
        _ => return Err(format!("Unsupported URL scheme: {scheme}")),
    };

    if !is_secure {
        if !allow_cleartext {
            return Err("Release builds strictly require HTTPS/WSS.".into());
        }
        // Validate host is local or RFC1918 private LAN via shared policy
        let check_origin = format!(
            "http://{}{}",
            url.host_str().unwrap_or_default(),
            url.port().map(|p| format!(":{p}")).unwrap_or_default()
        );
        crate::csp::normalize_configured_server_origin(&check_origin, true)?;
    }

    Ok(is_secure)
}

/// Executes a synchronous WinHTTP HTTP/HTTPS request (supports TLS 1.3 via Windows Schannel).
pub fn http_request(
    method: &str,
    raw_url: &str,
    bearer_token: Option<&str>,
    json_body: Option<&str>,
    timeout_ms: i32,
) -> Result<HttpResponse, String> {
    let parsed = Url::parse(raw_url).map_err(|e| format!("Invalid URL: {e}"))?;
    let is_secure = validate_endpoint_scheme(&parsed, false)?;

    let host = parsed
        .host_str()
        .ok_or_else(|| "URL is missing a host".to_string())?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "URL is missing a port".to_string())?;
    let mut path_and_query = parsed.path().to_string();
    if path_and_query.is_empty() {
        path_and_query.push('/');
    }
    if let Some(q) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }

    let agent_w = to_wide_null(USER_AGENT);
    let session = WinHttpHandle::new(
        unsafe {
            WinHttpOpen(
                PCWSTR(agent_w.as_ptr()),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            )
        },
        "WinHttpOpen",
    )?;

    let _ = unsafe {
        WinHttpSetTimeouts(session.0, timeout_ms, timeout_ms, timeout_ms, timeout_ms)
    };

    let host_w = to_wide_null(host);
    let connect = WinHttpHandle::new(
        unsafe { WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), port, 0) },
        "WinHttpConnect",
    )?;

    let method_w = to_wide_null(method);
    let path_w = to_wide_null(&path_and_query);
    let flags = if is_secure {
        WINHTTP_FLAG_SECURE
    } else {
        WINHTTP_OPEN_REQUEST_FLAGS(0)
    };

    let request = WinHttpHandle::new(
        unsafe {
            WinHttpOpenRequest(
                connect.0,
                PCWSTR(method_w.as_ptr()),
                PCWSTR(path_w.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                ptr::null(),
                flags,
            )
        },
        "WinHttpOpenRequest",
    )?;

    let mut header_lines = String::new();
    if let Some(tok) = bearer_token {
        if tok.contains('\r') || tok.contains('\n') {
            return Err("Invalid control characters in bearer token".into());
        }
        header_lines.push_str("Authorization: Bearer ");
        header_lines.push_str(tok);
        header_lines.push_str("\r\n");
    }
    if json_body.is_some() {
        header_lines.push_str("Content-Type: application/json\r\n");
    }
    let headers_w = if header_lines.is_empty() {
        None
    } else {
        Some(to_wide_no_null(&header_lines))
    };

    let body_bytes = json_body.map(|s| s.as_bytes());
    let (body_ptr, body_len) = match body_bytes {
        Some(b) if !b.is_empty() => (Some(b.as_ptr() as *const c_void), b.len() as u32),
        _ => (None, 0u32),
    };

    unsafe {
        WinHttpSendRequest(
            request.0,
            headers_w.as_deref(),
            body_ptr,
            body_len,
            body_len,
            0,
        )
    }
    .map_err(|e| format!("WinHttpSendRequest failed: {e}"))?;

    unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) }
        .map_err(|e| format!("WinHttpReceiveResponse failed: {e}"))?;

    let mut status_code: u32 = 0;
    let mut status_size: u32 = std::mem::size_of::<u32>() as u32;
    let mut header_index: u32 = 0;
    unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_size,
            &mut header_index,
        )
    }
    .map_err(|e| format!("WinHttpQueryHeaders(status) failed: {e}"))?;

    let mut body = Vec::new();
    loop {
        let mut available: u32 = 0;
        unsafe { WinHttpQueryDataAvailable(request.0, &mut available) }
            .map_err(|e| format!("WinHttpQueryDataAvailable failed: {e}"))?;
        if available == 0 {
            break;
        }
        let chunk_len = (available as usize).min(65536);
        if body.len().saturating_add(chunk_len) > MAX_RESPONSE_BYTES {
            return Err("HTTP response exceeded maximum allowed size".into());
        }
        let mut buf = vec![0u8; chunk_len];
        let mut read: u32 = 0;
        unsafe {
            WinHttpReadData(
                request.0,
                buf.as_mut_ptr() as *mut c_void,
                chunk_len as u32,
                &mut read,
            )
        }
        .map_err(|e| format!("WinHttpReadData failed: {e}"))?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&buf[..read as usize]);
    }

    Ok(HttpResponse {
        status: status_code as u16,
        body,
    })
}

/// Native Windows WinHTTP RFC 6455 WebSocket client (`ws://` and `wss://`).
/// Field order is intentional: Rust drops fields top-to-bottom, closing child WinHTTP
/// handles (`ws` -> `_connect` -> `_session`) strictly in reverse creation order.
pub struct WinHttpWebSocket {
    ws: WinHttpHandle,
    _connect: WinHttpHandle,
    _session: WinHttpHandle,
    closed: AtomicBool,
}

unsafe impl Send for WinHttpWebSocket {}
unsafe impl Sync for WinHttpWebSocket {}

impl WinHttpWebSocket {
    pub fn connect(raw_ws_url: &str, connect_timeout_ms: i32) -> Result<Self, String> {
        let parsed = Url::parse(raw_ws_url).map_err(|e| format!("Invalid WebSocket URL: {e}"))?;
        let is_secure = validate_endpoint_scheme(&parsed, true)?;

        let host = parsed
            .host_str()
            .ok_or_else(|| "WebSocket URL is missing host".to_string())?;
        let port = parsed.port().unwrap_or(if is_secure { 443 } else { 80 });
        let mut path_and_query = parsed.path().to_string();
        if path_and_query.is_empty() {
            path_and_query.push('/');
        }
        if let Some(q) = parsed.query() {
            path_and_query.push('?');
            path_and_query.push_str(q);
        }

        let agent_w = to_wide_null(USER_AGENT);
        let session = WinHttpHandle::new(
            unsafe {
                WinHttpOpen(
                    PCWSTR(agent_w.as_ptr()),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    0,
                )
            },
            "WinHttpOpen(ws)",
        )?;
        // Connect timeout bounded; receive timeout set to 45s so dead TCP sockets wake up cleanly
        let _ = unsafe {
            WinHttpSetTimeouts(
                session.0,
                connect_timeout_ms,
                connect_timeout_ms,
                15_000,
                45_000,
            )
        };

        let host_w = to_wide_null(host);
        let connect = WinHttpHandle::new(
            unsafe { WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), port, 0) },
            "WinHttpConnect(ws)",
        )?;

        let get_w = to_wide_null("GET");
        let path_w = to_wide_null(&path_and_query);
        let flags = if is_secure {
            WINHTTP_FLAG_SECURE
        } else {
            WINHTTP_OPEN_REQUEST_FLAGS(0)
        };
        let request = WinHttpHandle::new(
            unsafe {
                WinHttpOpenRequest(
                    connect.0,
                    PCWSTR(get_w.as_ptr()),
                    PCWSTR(path_w.as_ptr()),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    ptr::null(),
                    flags,
                )
            },
            "WinHttpOpenRequest(ws)",
        )?;

        unsafe { WinHttpSetOption(Some(request.0), WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, None) }
            .map_err(|e| format!("WinHttpSetOption(UPGRADE_TO_WEB_SOCKET) failed: {e}"))?;

        unsafe { WinHttpSendRequest(request.0, None, None, 0, 0, 0) }
            .map_err(|e| format!("WinHttpSendRequest(ws) failed: {e}"))?;

        unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) }
            .map_err(|e| format!("WinHttpReceiveResponse(ws) failed: {e}"))?;

        let mut status_code: u32 = 0;
        let mut status_size: u32 = std::mem::size_of::<u32>() as u32;
        let mut header_index: u32 = 0;
        unsafe {
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some(&mut status_code as *mut u32 as *mut c_void),
                &mut status_size,
                &mut header_index,
            )
        }
        .map_err(|e| format!("WinHttpQueryHeaders(ws status) failed: {e}"))?;

        if status_code != 101 {
            return Err(format!("WebSocket upgrade failed with HTTP {status_code}"));
        }

        let ws = WinHttpHandle::new(
            unsafe { WinHttpWebSocketCompleteUpgrade(request.0, None) },
            "WinHttpWebSocketCompleteUpgrade",
        )?;

        // `request` drops here as required by WinHTTP docs once upgraded.
        Ok(Self {
            ws,
            _connect: connect,
            _session: session,
            closed: AtomicBool::new(false),
        })
    }

    pub fn send_text(&self, text: &str) -> Result<(), String> {
        let rc = unsafe {
            WinHttpWebSocketSend(
                self.ws.0,
                WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
                Some(text.as_bytes()),
            )
        };
        if rc != 0 {
            return Err(format!("WinHttpWebSocketSend failed (code {rc})"));
        }
        Ok(())
    }

    /// Blocks until a complete UTF-8 message arrives, returning `Ok(None)` on clean server close.
    pub fn receive_text(&self) -> Result<Option<String>, String> {
        let mut assembled: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 16384];
        loop {
            let mut bytes_read: u32 = 0;
            let mut buf_type = WINHTTP_WEB_SOCKET_BUFFER_TYPE(0);
            let rc = unsafe {
                WinHttpWebSocketReceive(
                    self.ws.0,
                    chunk.as_mut_ptr() as *mut c_void,
                    chunk.len() as u32,
                    &mut bytes_read,
                    &mut buf_type,
                )
            };
            if rc != 0 {
                return Err(format!("WinHttpWebSocketReceive failed (code {rc})"));
            }
            if buf_type == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE {
                return Ok(None);
            }
            if assembled.len().saturating_add(bytes_read as usize) > 2 * 1024 * 1024 {
                return Err("WebSocket message exceeded 2 MiB safety cap".into());
            }
            assembled.extend_from_slice(&chunk[..bytes_read as usize]);
            if buf_type == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE {
                let text = String::from_utf8_lossy(&assembled).into_owned();
                return Ok(Some(text));
            }
            if buf_type != WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE {
                // Ignore non-UTF8 binary frame and continue waiting for text messages
                assembled.clear();
            }
        }
    }

    /// Sends an RFC 6455 close frame without calling `WinHttpWebSocketReceive` (safe to call
    /// concurrently from another thread while `receive_text` is blocked on the main loop).
    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            unsafe {
                let _ = WinHttpWebSocketShutdown(self.ws.0, 1000u16, None, 0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_mutex_supports_single_instance_and_reacquisition_after_drop() {
        let name = format!("Local\\PaneUnitTestMutex_{}", std::process::id());
        let first = WindowsNamedMutexGuard::try_acquire_single_instance(&name)
            .expect("create mutex")
            .expect("first holder must acquire");
        let second = WindowsNamedMutexGuard::try_acquire_single_instance(&name)
            .expect("second probe must not fail");
        assert!(
            second.is_none(),
            "second caller must see ERROR_ALREADY_EXISTS while first holds mutex"
        );
        drop(first);

        let third = WindowsNamedMutexGuard::try_acquire_single_instance(&name)
            .expect("reacquire after drop");
        assert!(third.is_some(), "mutex must be acquirable again after drop");
        drop(third);

        // Self-Audit H3: read-only OpenMutexW probe MUST return false without creating/hijacking mutex
        assert!(!WindowsNamedMutexGuard::is_named_mutex_present(&name));
        let fourth = WindowsNamedMutexGuard::try_acquire_single_instance(&name)
            .expect("acquire after read-only probe")
            .expect("read-only probe must not hold single-instance mutex");
        assert!(WindowsNamedMutexGuard::is_named_mutex_present(&name));
        drop(fourth);
        assert!(!WindowsNamedMutexGuard::is_named_mutex_present(&name));
    }
}
