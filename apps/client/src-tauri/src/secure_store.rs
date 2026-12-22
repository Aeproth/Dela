use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::config::app_data_dir;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredAuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    #[serde(default = "default_expires_in")]
    pub expires_in_seconds: u64,
}

fn default_expires_in() -> u64 {
    900
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecureTokenSaveResult {
    pub supported: bool,
    pub verified: bool,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecureTokenLoadResult {
    pub supported: bool,
    pub tokens: Option<StoredAuthTokens>,
    pub corrupted: bool,
    #[serde(default)]
    pub temporarily_unavailable: bool,
    pub error: Option<String>,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecureTokenClearResult {
    pub supported: bool,
    pub cleared: bool,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeAuthRefreshResult {
    pub supported: bool,
    pub refreshed: bool,
    pub auth_rejected: bool,
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_in_seconds: u64,
    pub error: Option<String>,
}

pub fn default_token_vault_path() -> PathBuf {
    app_data_dir().join("auth_tokens.dpapi")
}

#[cfg(target_os = "windows")]
pub mod windows_dpapi {
    use super::{
        SecureTokenClearResult, SecureTokenLoadResult, SecureTokenSaveResult, StoredAuthTokens,
    };
    use std::ffi::{c_void, OsStr};
    use std::fs;
    use std::io::ErrorKind;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    const FILE_MAGIC: &[u8] = b"PANE_DPAPI_V1\0";
    const APP_ENTROPY: &[u8] = b"pane-auth-tokens-dpapi-v1";
    const BACKEND_NAME: &str = "windows-dpapi";
    const DEFAULT_MAX_TRANSIENT_RETRIES: usize = 2;
    const DEFAULT_RETRY_BASE_DELAY_MS: u64 = 50;

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum DpapiError {
        /// Ciphertext is tampered, malformed, encrypted under a different user/entropy, or key permanently invalid.
        PermanentCorruption(String),
        /// Transient OS/service/filesystem/lock issue; existing encrypted file must NOT be deleted.
        TemporarilyUnavailable(String),
    }

    impl DpapiError {
        pub fn message(&self) -> &str {
            match self {
                Self::PermanentCorruption(m) | Self::TemporarilyUnavailable(m) => m,
            }
        }
    }

    /// Classifies a Win32 HRESULT from `CryptUnprotectData` into permanent corruption vs transient failure.
    pub fn is_permanent_dpapi_hresult(hresult_bits: u32) -> bool {
        matches!(
            hresult_bits,
            0x80090005 // NTE_BAD_DATA (corrupted ciphertext / wrong user / wrong entropy)
                | 0x8007000D // HRESULT_FROM_WIN32(ERROR_INVALID_DATA)
                | 0x8009200D // CRYPT_E_BAD_MSG
                | 0x8009200A // CRYPT_E_INVALID_MSG_TYPE
                | 0x80092002 // CRYPT_E_UNEXPECTED_ENCODING
                | 0x80070057 // E_INVALIDARG
                | 0x80071771 // HRESULT_FROM_WIN32(ERROR_DECRYPTION_FAILED)
                | 0x8009000B // NTE_BAD_KEY_STATE
        )
    }

    fn zeroize_bytes(bytes: &mut [u8]) {
        for b in bytes.iter_mut() {
            unsafe {
                ptr::write_volatile(b, 0);
            }
        }
    }

    fn to_wide_null(path: &Path) -> Vec<u16> {
        OsStr::new(path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn unique_sibling_temp_path(path: &Path) -> PathBuf {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("auth_tokens.dpapi");
        let tmp_name = format!("{file_name}.{}.{nanos}.{seq}.tmp", std::process::id());
        path.with_file_name(tmp_name)
    }

    /// Atomically replaces `dest` with `src` using Win32 `MoveFileExW` with
    /// `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`, with bounded retries for brief locks.
    pub fn atomic_replace_file(
        src: &Path,
        dest: &Path,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> Result<(), String> {
        let src_wide = to_wide_null(src);
        let dest_wide = to_wide_null(dest);
        let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;

        let mut attempt = 0;
        loop {
            let res = unsafe {
                MoveFileExW(
                    PCWSTR(src_wide.as_ptr()),
                    PCWSTR(dest_wide.as_ptr()),
                    flags,
                )
            };
            match res {
                Ok(()) => return Ok(()),
                Err(err) if attempt < max_retries => {
                    attempt += 1;
                    if retry_delay_ms > 0 {
                        thread::sleep(Duration::from_millis(retry_delay_ms * (attempt as u64)));
                    }
                    let _ = err;
                }
                Err(err) => {
                    return Err(format!("Atomic MoveFileExW replacement failed: {err}"));
                }
            }
        }
    }

    pub fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if plaintext.is_empty() {
            return Err("Refused to encrypt empty auth token payload".into());
        }
        let mut in_copy = plaintext.to_vec();
        let mut entropy_copy = APP_ENTROPY.to_vec();

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(in_copy.len()).map_err(|_| "Token payload too large")?,
            pbData: in_copy.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy_copy.len() as u32,
            pbData: entropy_copy.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();

        let status = unsafe {
            CryptProtectData(
                &in_blob,
                PCWSTR::null(),
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };

        zeroize_bytes(&mut in_copy);
        zeroize_bytes(&mut entropy_copy);

        if let Err(err) = status {
            return Err(format!("Windows DPAPI encryption failed: {err}"));
        }
        if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            return Err("Windows DPAPI returned an empty ciphertext".into());
        }

        let protected = unsafe {
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let vec = slice.to_vec();
            let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut c_void)));
            vec
        };

        Ok(protected)
    }

    pub fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, DpapiError> {
        if ciphertext.is_empty() {
            return Err(DpapiError::PermanentCorruption(
                "Encrypted auth token payload is empty".into(),
            ));
        }
        let mut in_copy = ciphertext.to_vec();
        let mut entropy_copy = APP_ENTROPY.to_vec();

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(in_copy.len())
                .map_err(|_| DpapiError::PermanentCorruption("Ciphertext too large".into()))?,
            pbData: in_copy.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy_copy.len() as u32,
            pbData: entropy_copy.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();

        let status = unsafe {
            CryptUnprotectData(
                &in_blob,
                None,
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };

        zeroize_bytes(&mut entropy_copy);

        if let Err(err) = status {
            let bits = err.code().0 as u32;
            let msg = format!("Windows DPAPI decryption failed: {err}");
            if is_permanent_dpapi_hresult(bits) {
                return Err(DpapiError::PermanentCorruption(msg));
            }
            return Err(DpapiError::TemporarilyUnavailable(msg));
        }
        if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            return Err(DpapiError::PermanentCorruption(
                "Windows DPAPI returned empty plaintext".into(),
            ));
        }

        let plain = unsafe {
            let slice = std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize);
            let vec = slice.to_vec();
            zeroize_bytes(slice);
            let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut c_void)));
            vec
        };

        Ok(plain)
    }

    fn verify_temp_file_tokens<F>(
        tmp_path: &Path,
        expected: &StoredAuthTokens,
        unprotect_fn: &mut F,
    ) -> Result<(), String>
    where
        F: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        let raw = fs::read(tmp_path)
            .map_err(|e| format!("Failed reading back temp DPAPI token file: {e}"))?;
        if raw.len() <= FILE_MAGIC.len() || &raw[..FILE_MAGIC.len()] != FILE_MAGIC {
            return Err("Temp DPAPI token file header verification failed".into());
        }
        let mut plain = unprotect_fn(&raw[FILE_MAGIC.len()..])
            .map_err(|e| format!("Temp DPAPI verification decrypt failed: {}", e.message()))?;
        let parsed: Result<StoredAuthTokens, _> = serde_json::from_slice(&plain);
        zeroize_bytes(&mut plain);

        match parsed {
            Ok(decoded) if &decoded == expected => Ok(()),
            Ok(_) => Err("DPAPI token pre-commit read-back mismatch".into()),
            Err(err) => Err(format!("DPAPI token verification JSON parse failed: {err}")),
        }
    }

    pub fn save_tokens_to_path_with_ops<FP, FU>(
        path: &Path,
        tokens: &StoredAuthTokens,
        mut protect_fn: FP,
        mut unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> Result<SecureTokenSaveResult, String>
    where
        FP: FnMut(&[u8]) -> Result<Vec<u8>, String>,
        FU: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        if tokens.access_token.trim().is_empty() || tokens.refresh_token.trim().is_empty() {
            return Err("Access token and refresh token must be non-empty".into());
        }

        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating secure token directory: {e}"))?;
        }

        let mut json_bytes = serde_json::to_vec(tokens)
            .map_err(|e| format!("Failed serializing auth tokens: {e}"))?;

        let mut attempt = 0;
        let protected = loop {
            match protect_fn(&json_bytes) {
                Ok(bytes) => break Ok(bytes),
                Err(err) if attempt < max_retries => {
                    attempt += 1;
                    if retry_delay_ms > 0 {
                        thread::sleep(Duration::from_millis(retry_delay_ms * (attempt as u64)));
                    }
                    let _ = err;
                }
                Err(err) => break Err(err),
            }
        };
        zeroize_bytes(&mut json_bytes);
        let protected = protected?;

        let mut file_bytes = Vec::with_capacity(FILE_MAGIC.len() + protected.len());
        file_bytes.extend_from_slice(FILE_MAGIC);
        file_bytes.extend_from_slice(&protected);

        // 1. Write to unique sibling temp file without touching existing `path`
        let tmp_path = unique_sibling_temp_path(path);
        if let Err(err) = fs::write(&tmp_path, &file_bytes) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed writing temp DPAPI token file: {err}"));
        }

        // 2. Verify full read-back & decrypt on `tmp_path` BEFORE replacing existing `path`
        if let Err(err) = verify_temp_file_tokens(&tmp_path, tokens, &mut unprotect_fn) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        // 3. Atomically replace `path` using Win32 MoveFileExW (existing file stays intact on error)
        if let Err(err) = atomic_replace_file(&tmp_path, path, max_retries, retry_delay_ms) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        Ok(SecureTokenSaveResult {
            supported: true,
            verified: true,
            backend: BACKEND_NAME.into(),
        })
    }

    pub fn save_tokens_to_path(
        path: &Path,
        tokens: &StoredAuthTokens,
    ) -> Result<SecureTokenSaveResult, String> {
        save_tokens_to_path_with_ops(
            path,
            tokens,
            dpapi_protect,
            dpapi_unprotect,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
        )
    }

    pub fn load_tokens_from_path_with_unprotect<FU>(
        path: &Path,
        mut unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> SecureTokenLoadResult
    where
        FU: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        // Step 1: Read file bytes with bounded retry for transient locks/sharing violations
        let mut read_attempt = 0;
        let raw = loop {
            match fs::read(path) {
                Ok(bytes) => break bytes,
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return SecureTokenLoadResult {
                        supported: true,
                        tokens: None,
                        corrupted: false,
                        temporarily_unavailable: false,
                        error: None,
                        backend: BACKEND_NAME.into(),
                    };
                }
                Err(err) if read_attempt < max_retries => {
                    read_attempt += 1;
                    if retry_delay_ms > 0 {
                        thread::sleep(Duration::from_millis(
                            retry_delay_ms * (read_attempt as u64),
                        ));
                    }
                    let _ = err;
                }
                Err(err) => {
                    // Transient I/O / file lock error: NEVER delete the encrypted file!
                    return SecureTokenLoadResult {
                        supported: true,
                        tokens: None,
                        corrupted: false,
                        temporarily_unavailable: true,
                        error: Some(format!("DPAPI token file is temporarily unreadable: {err}")),
                        backend: BACKEND_NAME.into(),
                    };
                }
            }
        };

        // Step 2: Validate magic header (permanent structural corruption if invalid)
        if raw.len() <= FILE_MAGIC.len() || &raw[..FILE_MAGIC.len()] != FILE_MAGIC {
            let _ = fs::remove_file(path);
            return SecureTokenLoadResult {
                supported: true,
                tokens: None,
                corrupted: true,
                temporarily_unavailable: false,
                error: Some("Corrupted or invalid DPAPI token file header".into()),
                backend: BACKEND_NAME.into(),
            };
        }

        // Step 3: Decrypt with bounded retry on transient DPAPI errors; delete ONLY on permanent corruption
        let mut dec_attempt = 0;
        let mut plain = loop {
            match unprotect_fn(&raw[FILE_MAGIC.len()..]) {
                Ok(p) => break p,
                Err(DpapiError::PermanentCorruption(err)) => {
                    let _ = fs::remove_file(path);
                    return SecureTokenLoadResult {
                        supported: true,
                        tokens: None,
                        corrupted: true,
                        temporarily_unavailable: false,
                        error: Some(err),
                        backend: BACKEND_NAME.into(),
                    };
                }
                Err(DpapiError::TemporarilyUnavailable(err)) => {
                    if dec_attempt < max_retries {
                        dec_attempt += 1;
                        if retry_delay_ms > 0 {
                            thread::sleep(Duration::from_millis(
                                retry_delay_ms * (dec_attempt as u64),
                            ));
                        }
                        continue;
                    }
                    // Transient DPAPI unavailability: preserve encrypted file untouched!
                    return SecureTokenLoadResult {
                        supported: true,
                        tokens: None,
                        corrupted: false,
                        temporarily_unavailable: true,
                        error: Some(err),
                        backend: BACKEND_NAME.into(),
                    };
                }
            }
        };

        let parsed: Result<StoredAuthTokens, _> = serde_json::from_slice(&plain);
        zeroize_bytes(&mut plain);

        match parsed {
            Ok(tokens)
                if !tokens.access_token.trim().is_empty()
                    && !tokens.refresh_token.trim().is_empty() =>
            {
                SecureTokenLoadResult {
                    supported: true,
                    tokens: Some(tokens),
                    corrupted: false,
                    temporarily_unavailable: false,
                    error: None,
                    backend: BACKEND_NAME.into(),
                }
            }
            _ => {
                let _ = fs::remove_file(path);
                SecureTokenLoadResult {
                    supported: true,
                    tokens: None,
                    corrupted: true,
                    temporarily_unavailable: false,
                    error: Some("Decrypted token payload was malformed".into()),
                    backend: BACKEND_NAME.into(),
                }
            }
        }
    }

    pub fn load_tokens_from_path(path: &Path) -> SecureTokenLoadResult {
        load_tokens_from_path_with_unprotect(
            path,
            dpapi_unprotect,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
        )
    }

    pub fn clear_tokens_at_path(path: &Path) -> SecureTokenClearResult {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        let legacy_tmp = path.with_extension("dpapi.tmp");
        if legacy_tmp.exists() {
            let _ = fs::remove_file(&legacy_tmp);
        }
        SecureTokenClearResult {
            supported: true,
            cleared: true,
            backend: BACKEND_NAME.into(),
        }
    }

    pub fn auth_refresh_mutex_name() -> &'static str {
        #[cfg(debug_assertions)]
        {
            "Local\\PaneAuthRefreshMutex_Test"
        }
        #[cfg(not(debug_assertions))]
        {
            "Local\\PaneAuthRefreshMutex_Prod"
        }
    }

    /// Serializes `/api/auth/refresh` across both the Windows GUI process and the headless
    /// `--sync-agent` background process using a Windows Named Mutex + DPAPI vault re-check.
    /// Prevents single-use refresh-token reuse revocation when both processes hit 401 together.
    pub fn refresh_tokens_locked(
        vault_path: &Path,
        server_url: &str,
        failed_access_token: Option<&str>,
        failed_refresh_token: Option<&str>,
    ) -> super::NativeAuthRefreshResult {
        let _lock = match crate::windows_http::WindowsNamedMutexGuard::acquire(
            auth_refresh_mutex_name(),
            15_000,
        ) {
            Ok(g) => g,
            Err(err) => {
                return super::NativeAuthRefreshResult {
                    supported: true,
                    refreshed: false,
                    auth_rejected: false,
                    access_token: None,
                    refresh_token: None,
                    expires_in_seconds: 900,
                    error: Some(err),
                };
            }
        };

        let loaded = load_tokens_from_path(vault_path);
        if loaded.temporarily_unavailable {
            return super::NativeAuthRefreshResult {
                supported: true,
                refreshed: false,
                auth_rejected: false,
                access_token: None,
                refresh_token: None,
                expires_in_seconds: 900,
                error: loaded.error,
            };
        }

        let current = match loaded.tokens {
            Some(t) => t,
            None => {
                return super::NativeAuthRefreshResult {
                    supported: true,
                    refreshed: false,
                    auth_rejected: true,
                    access_token: None,
                    refresh_token: None,
                    expires_in_seconds: 900,
                    error: Some("No stored refresh token available".into()),
                };
            }
        };

        let access_already_rotated = failed_access_token
            .map(|f| !f.trim().is_empty() && f != current.access_token)
            .unwrap_or(false);
        let refresh_already_rotated = failed_refresh_token
            .map(|f| !f.trim().is_empty() && f != current.refresh_token)
            .unwrap_or(false);
        if access_already_rotated || refresh_already_rotated {
            return super::NativeAuthRefreshResult {
                supported: true,
                refreshed: true,
                auth_rejected: false,
                access_token: Some(current.access_token),
                refresh_token: Some(current.refresh_token),
                expires_in_seconds: current.expires_in_seconds,
                error: None,
            };
        }

        let base = server_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return super::NativeAuthRefreshResult {
                supported: true,
                refreshed: false,
                auth_rejected: false,
                access_token: None,
                refresh_token: None,
                expires_in_seconds: 900,
                error: Some("Server URL not configured".into()),
            };
        }

        let body = serde_json::json!({ "refreshToken": current.refresh_token }).to_string();
        let refresh_url = format!("{base}/api/auth/refresh");
        match crate::windows_http::http_request("POST", &refresh_url, None, Some(&body), 15_000) {
            Ok(resp) => {
                if (200..300).contains(&resp.status) {
                    if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&resp.body) {
                        let tok_obj = parsed.get("tokens");
                        let next_access = tok_obj
                            .and_then(|t| t.get("accessToken"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let next_refresh = tok_obj
                            .and_then(|t| t.get("refreshToken"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let expires_in = tok_obj
                            .and_then(|t| t.get("expiresInSeconds"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(900);
                        if !next_access.is_empty() && !next_refresh.is_empty() {
                            let next_tokens = StoredAuthTokens {
                                access_token: next_access.clone(),
                                refresh_token: next_refresh.clone(),
                                expires_in_seconds: expires_in,
                            };
                            if let Err(save_err) = save_tokens_to_path(vault_path, &next_tokens) {
                                return super::NativeAuthRefreshResult {
                                    supported: true,
                                    refreshed: false,
                                    auth_rejected: false,
                                    access_token: None,
                                    refresh_token: None,
                                    expires_in_seconds: 900,
                                    error: Some(save_err),
                                };
                            }
                            return super::NativeAuthRefreshResult {
                                supported: true,
                                refreshed: true,
                                auth_rejected: false,
                                access_token: Some(next_access),
                                refresh_token: Some(next_refresh),
                                expires_in_seconds: expires_in,
                                error: None,
                            };
                        }
                    }
                    super::NativeAuthRefreshResult {
                        supported: true,
                        refreshed: false,
                        auth_rejected: false,
                        access_token: None,
                        refresh_token: None,
                        expires_in_seconds: 900,
                        error: Some("Malformed token refresh response".into()),
                    }
                } else {
                    let rejected = matches!(resp.status, 400 | 401 | 403);
                    if rejected {
                        clear_tokens_at_path(vault_path);
                    }
                    super::NativeAuthRefreshResult {
                        supported: true,
                        refreshed: false,
                        auth_rejected: rejected,
                        access_token: None,
                        refresh_token: None,
                        expires_in_seconds: 900,
                        error: Some(format!("Refresh failed (HTTP {})", resp.status)),
                    }
                }
            }
            Err(net_err) => {
                // Network failure: NEVER wipe stored tokens!
                super::NativeAuthRefreshResult {
                    supported: true,
                    refreshed: false,
                    auth_rejected: false,
                    access_token: None,
                    refresh_token: None,
                    expires_in_seconds: 900,
                    error: Some(net_err),
                }
            }
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::windows_dpapi::*;
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_test_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "pane-dpapi-test-{label}-{}-{nanos}.dpapi",
            std::process::id()
        ))
    }

    #[test]
    fn dpapi_encrypts_verifies_loads_and_clears_tokens_without_plaintext_on_disk() {
        let path = unique_test_path("roundtrip");
        let tokens = StoredAuthTokens {
            access_token: "eyJhbGciOiJIUzI1NiJ9.access-secret-payload.sig123".into(),
            refresh_token: "rt_super_secret_refresh_token_9876543210".into(),
            expires_in_seconds: 900,
        };

        let saved = save_tokens_to_path(&path, &tokens).expect("dpapi save");
        assert!(saved.supported);
        assert!(saved.verified);
        assert_eq!(saved.backend, "windows-dpapi");

        // On-disk file MUST NOT contain plaintext access or refresh tokens
        let raw_on_disk = fs::read(&path).expect("read encrypted file");
        let raw_lossy = String::from_utf8_lossy(&raw_on_disk);
        assert!(!raw_lossy.contains("access-secret-payload"));
        assert!(!raw_lossy.contains("rt_super_secret_refresh_token_9876543210"));

        let loaded = load_tokens_from_path(&path);
        assert!(loaded.supported);
        assert!(!loaded.corrupted);
        assert!(!loaded.temporarily_unavailable);
        assert_eq!(loaded.tokens, Some(tokens));

        let cleared = clear_tokens_at_path(&path);
        assert!(cleared.cleared);
        assert!(!path.exists());

        let after_clear = load_tokens_from_path(&path);
        assert!(!after_clear.corrupted);
        assert!(!after_clear.temporarily_unavailable);
        assert_eq!(after_clear.tokens, None);
    }

    #[test]
    fn dpapi_detects_tampered_or_corrupted_ciphertext_and_cleans_up_safely() {
        let path = unique_test_path("tampered");
        let tokens = StoredAuthTokens {
            access_token: "jwt-token-abc".into(),
            refresh_token: "refresh-token-xyz".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path(&path, &tokens).expect("dpapi save");

        // Flip a byte inside the encrypted payload
        let mut bytes = fs::read(&path).expect("read blob");
        let last_idx = bytes.len() - 1;
        bytes[last_idx] ^= 0xff;
        fs::write(&path, &bytes).expect("write tampered blob");

        let loaded = load_tokens_from_path(&path);
        assert!(loaded.supported);
        assert!(loaded.corrupted);
        assert!(!loaded.temporarily_unavailable);
        assert_eq!(loaded.tokens, None);
        assert!(loaded.error.is_some());
        // Permanently corrupted file is automatically cleaned up
        assert!(!path.exists());

        // Invalid header / garbage file is also rejected and removed
        fs::write(&path, b"NOT_A_VALID_DPAPI_HEADER_123456").expect("write garbage");
        let garbage = load_tokens_from_path(&path);
        assert!(garbage.corrupted);
        assert!(!garbage.temporarily_unavailable);
        assert_eq!(garbage.tokens, None);
        assert!(!path.exists());
    }

    #[test]
    fn dpapi_rejects_empty_tokens_without_writing_file() {
        let path = unique_test_path("empty");
        let bad = StoredAuthTokens {
            access_token: "   ".into(),
            refresh_token: "valid-refresh".into(),
            expires_in_seconds: 900,
        };
        assert!(save_tokens_to_path(&path, &bad).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn dpapi_preserves_existing_valid_file_on_failed_update_or_preverification_error() {
        let path = unique_test_path("atomic-preserve");
        let original = StoredAuthTokens {
            access_token: "jwt.original.v1".into(),
            refresh_token: "rt.original.v1".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path(&path, &original).expect("initial save");

        let updated = StoredAuthTokens {
            access_token: "jwt.updated.v2".into(),
            refresh_token: "rt.updated.v2".into(),
            expires_in_seconds: 900,
        };

        // 1. Encrypt failure leaves original file completely intact
        let enc_err = save_tokens_to_path_with_ops(
            &path,
            &updated,
            |_| Err("Transient DPAPI service error".into()),
            dpapi_unprotect,
            1,
            0,
        );
        assert!(enc_err.is_err());
        assert!(path.exists());
        assert_eq!(load_tokens_from_path(&path).tokens, Some(original.clone()));

        // 2. Pre-replace read-back verification failure leaves original file completely intact
        let verify_err = save_tokens_to_path_with_ops(
            &path,
            &updated,
            dpapi_protect,
            |_| Err(DpapiError::TemporarilyUnavailable("Simulated verify failure".into())),
            0,
            0,
        );
        assert!(verify_err.is_err());
        assert!(path.exists());
        assert_eq!(load_tokens_from_path(&path).tokens, Some(original.clone()));

        // 3. Atomic replacement succeeds cleanly with MoveFileExW
        save_tokens_to_path(&path, &updated).expect("atomic replace");
        assert_eq!(load_tokens_from_path(&path).tokens, Some(updated));
        clear_tokens_at_path(&path);
    }

    #[test]
    fn dpapi_transient_unavailability_never_deletes_valid_tokens_and_recovers_on_retry() {
        let path = unique_test_path("transient");
        let tokens = StoredAuthTokens {
            access_token: "jwt.transient.safe".into(),
            refresh_token: "rt.transient.safe".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path(&path, &tokens).expect("initial save");

        // 1. Exhausted transient errors MUST preserve the encrypted file untouched
        let mut attempts = 0usize;
        let unavailable = load_tokens_from_path_with_unprotect(
            &path,
            |_| {
                attempts += 1;
                Err(DpapiError::TemporarilyUnavailable(
                    "RPC_S_SERVER_UNAVAILABLE".into(),
                ))
            },
            2,
            0,
        );
        assert_eq!(attempts, 3); // initial + 2 bounded retries
        assert!(!unavailable.corrupted);
        assert!(unavailable.temporarily_unavailable);
        assert_eq!(unavailable.tokens, None);
        assert!(path.exists(), "Valid encrypted token file MUST NOT be deleted on transient error");

        // 2. Transient error that clears on retry recovers seamlessly without re-login
        let mut flaky_calls = 0usize;
        let recovered = load_tokens_from_path_with_unprotect(
            &path,
            |ct| {
                flaky_calls += 1;
                if flaky_calls == 1 {
                    return Err(DpapiError::TemporarilyUnavailable("Temporary DPAPI busy".into()));
                }
                dpapi_unprotect(ct)
            },
            2,
            0,
        );
        assert_eq!(flaky_calls, 2);
        assert!(!recovered.corrupted);
        assert!(!recovered.temporarily_unavailable);
        assert_eq!(recovered.tokens, Some(tokens.clone()));

        // 3. Normal load afterwards still decrypts the intact file
        let normal = load_tokens_from_path(&path);
        assert_eq!(normal.tokens, Some(tokens));

        // 4. Verify HRESULT classification distinguishes permanent vs transient codes
        assert!(is_permanent_dpapi_hresult(0x80090005)); // NTE_BAD_DATA
        assert!(is_permanent_dpapi_hresult(0x8007000D)); // ERROR_INVALID_DATA
        assert!(!is_permanent_dpapi_hresult(0x800706BA)); // RPC_S_SERVER_UNAVAILABLE
        assert!(!is_permanent_dpapi_hresult(0x80070020)); // ERROR_SHARING_VIOLATION

        clear_tokens_at_path(&path);
    }

    #[test]
    fn locked_windows_refresh_adopts_already_rotated_tokens_without_duplicate_network_call() {
        let path = unique_test_path("locked-refresh");
        let rotated = StoredAuthTokens {
            access_token: "jwt.rotated.v2".into(),
            refresh_token: "rt.rotated.v2".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path(&path, &rotated).expect("save rotated tokens");

        // Caller presents older failed v1 tokens -> locked refresh MUST adopt v2 from DPAPI
        // directly under Local\PaneAuthRefreshMutex_* without hitting network!
        let outcome = refresh_tokens_locked(
            &path,
            "http://127.0.0.1:1",
            Some("jwt.stale.v1"),
            Some("rt.stale.v1"),
        );
        assert!(outcome.supported);
        assert!(outcome.refreshed);
        assert!(!outcome.auth_rejected);
        assert_eq!(outcome.access_token.as_deref(), Some("jwt.rotated.v2"));
        assert_eq!(outcome.refresh_token.as_deref(), Some("rt.rotated.v2"));

        clear_tokens_at_path(&path);
    }
}
