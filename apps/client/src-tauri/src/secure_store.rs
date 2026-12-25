use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::config::app_data_dir;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredAuthTokens {
    pub access_token: String,
    #[serde(default)]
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
    #[serde(default)]
    pub auth_generation: u64,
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
    #[serde(default)]
    pub has_refresh_token: bool,
    #[serde(default)]
    pub native_refresh_managed: bool,
    #[serde(default)]
    pub auth_generation: u64,
    pub error: Option<String>,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecureTokenClearResult {
    pub supported: bool,
    pub cleared: bool,
    #[serde(default)]
    pub auth_generation: u64,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeLogoutResult {
    pub supported: bool,
    pub revoked_on_server: bool,
    pub queued_offline: bool,
    #[serde(default)]
    pub auth_generation: u64,
    pub error: Option<String>,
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
    #[serde(default)]
    pub native_refresh_managed: bool,
    #[serde(default)]
    pub auth_generation: u64,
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
    const PENDING_LOGOUT_MAGIC: &[u8] = b"PANE_DPAPI_LOGOUT_V1\0";
    const MAX_PENDING_LOGOUT_REVOCATIONS: usize = 16;
    const BACKEND_NAME: &str = "windows-dpapi";
    const DEFAULT_MAX_TRANSIENT_RETRIES: usize = 2;
    const DEFAULT_RETRY_BASE_DELAY_MS: u64 = 50;

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    #[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    pub struct PendingLogoutRevocation {
        pub id: String,
        pub server_url: String,
        pub refresh_token: String,
        pub device_id: Option<String>,
        pub all_devices: bool,
        pub created_at_ms: u64,
    }

    pub fn auth_vault_mutex_name() -> &'static str {
        #[cfg(debug_assertions)]
        {
            "Local\\PaneAuthVaultMutex_Test"
        }
        #[cfg(not(debug_assertions))]
        {
            "Local\\PaneAuthVaultMutex_Prod"
        }
    }

    pub fn auth_generation_path_for(vault_path: &Path) -> PathBuf {
        let base = vault_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("auth_tokens.dpapi");
        vault_path.with_file_name(format!("{base}.gen"))
    }

    pub fn pending_logout_path_for(vault_path: &Path) -> PathBuf {
        let base = vault_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("auth_tokens.dpapi");
        vault_path.with_file_name(format!("{base}.pending_logouts.dpapi"))
    }

    fn read_auth_generation_unlocked(vault_path: &Path) -> u64 {
        let gen_path = auth_generation_path_for(vault_path);
        fs::read_to_string(&gen_path)
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0)
    }

    fn write_auth_generation_unlocked(vault_path: &Path, generation: u64) -> Result<(), String> {
        let gen_path = auth_generation_path_for(vault_path);
        if let Some(parent) = gen_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating auth generation dir: {e}"))?;
        }
        let tmp = unique_sibling_temp_path(&gen_path);
        if let Err(err) = fs::write(&tmp, generation.to_string()) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed writing temp auth generation file: {err}"));
        }
        if let Err(err) = atomic_replace_file(
            &tmp,
            &gen_path,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
        ) {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
        Ok(())
    }

    fn bump_auth_generation_unlocked(vault_path: &Path) -> u64 {
        let next = read_auth_generation_unlocked(vault_path).saturating_add(1);
        let _ = write_auth_generation_unlocked(vault_path, next);
        next
    }

    pub fn read_auth_generation(vault_path: &Path) -> u64 {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(auth_vault_mutex_name(), 5_000)
                .ok();
        read_auth_generation_unlocked(vault_path)
    }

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

    fn save_tokens_unlocked_with_ops<FP, FU>(
        path: &Path,
        tokens: &StoredAuthTokens,
        mut protect_fn: FP,
        mut unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
        bump_generation: bool,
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

        let auth_generation = if bump_generation {
            bump_auth_generation_unlocked(path)
        } else {
            read_auth_generation_unlocked(path)
        };

        Ok(SecureTokenSaveResult {
            supported: true,
            verified: true,
            auth_generation,
            backend: BACKEND_NAME.into(),
        })
    }

    pub fn save_tokens_to_path_with_ops<FP, FU>(
        path: &Path,
        tokens: &StoredAuthTokens,
        protect_fn: FP,
        unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> Result<SecureTokenSaveResult, String>
    where
        FP: FnMut(&[u8]) -> Result<Vec<u8>, String>,
        FU: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(auth_vault_mutex_name(), 10_000)?;
        save_tokens_unlocked_with_ops(
            path,
            tokens,
            protect_fn,
            unprotect_fn,
            max_retries,
            retry_delay_ms,
            true,
        )
    }

    pub fn save_tokens_to_path_with_mutex(
        path: &Path,
        tokens: &StoredAuthTokens,
        vault_mutex_name: &str,
    ) -> Result<SecureTokenSaveResult, String> {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 10_000)?;
        save_tokens_unlocked_with_ops(
            path,
            tokens,
            dpapi_protect,
            dpapi_unprotect,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
            true,
        )
    }

    pub fn save_tokens_to_path(
        path: &Path,
        tokens: &StoredAuthTokens,
    ) -> Result<SecureTokenSaveResult, String> {
        save_tokens_to_path_with_mutex(path, tokens, auth_vault_mutex_name())
    }

    fn load_tokens_unlocked_with_unprotect<FU>(
        path: &Path,
        mut unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> SecureTokenLoadResult
    where
        FU: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        let current_gen = read_auth_generation_unlocked(path);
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
                        has_refresh_token: false,
                        native_refresh_managed: false,
                        auth_generation: current_gen,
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
                        has_refresh_token: false,
                        native_refresh_managed: false,
                        auth_generation: current_gen,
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
                has_refresh_token: false,
                native_refresh_managed: false,
                auth_generation: current_gen,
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
                        has_refresh_token: false,
                        native_refresh_managed: false,
                        auth_generation: current_gen,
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
                        has_refresh_token: false,
                        native_refresh_managed: false,
                        auth_generation: current_gen,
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
                    has_refresh_token: true,
                    native_refresh_managed: false,
                    auth_generation: current_gen,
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
                    has_refresh_token: false,
                    native_refresh_managed: false,
                    auth_generation: current_gen,
                    error: Some("Decrypted token payload was malformed".into()),
                    backend: BACKEND_NAME.into(),
                }
            }
        }
    }

    pub fn load_tokens_from_path_with_unprotect<FU>(
        path: &Path,
        unprotect_fn: FU,
        max_retries: usize,
        retry_delay_ms: u64,
    ) -> SecureTokenLoadResult
    where
        FU: FnMut(&[u8]) -> Result<Vec<u8>, DpapiError>,
    {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(auth_vault_mutex_name(), 10_000)
                .ok();
        load_tokens_unlocked_with_unprotect(path, unprotect_fn, max_retries, retry_delay_ms)
    }

    pub fn load_tokens_from_path_with_mutex(
        path: &Path,
        vault_mutex_name: &str,
    ) -> SecureTokenLoadResult {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 10_000).ok();
        load_tokens_unlocked_with_unprotect(
            path,
            dpapi_unprotect,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
        )
    }

    pub fn load_tokens_from_path(path: &Path) -> SecureTokenLoadResult {
        load_tokens_from_path_with_mutex(path, auth_vault_mutex_name())
    }

    fn clear_tokens_unlocked(path: &Path) -> SecureTokenClearResult {
        let next_gen = bump_auth_generation_unlocked(path);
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
            auth_generation: next_gen,
            backend: BACKEND_NAME.into(),
        }
    }

    pub fn clear_tokens_at_path_with_mutex(
        path: &Path,
        vault_mutex_name: &str,
    ) -> SecureTokenClearResult {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 10_000).ok();
        clear_tokens_unlocked(path)
    }

    pub fn clear_tokens_at_path(path: &Path) -> SecureTokenClearResult {
        clear_tokens_at_path_with_mutex(path, auth_vault_mutex_name())
    }

    fn load_pending_logouts_strict(
        vault_path: &Path,
    ) -> Result<Vec<PendingLogoutRevocation>, String> {
        let pending_path = pending_logout_path_for(vault_path);
        let raw = match fs::read(&pending_path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("Failed reading pending logout queue: {e}")),
        };
        if raw.len() <= PENDING_LOGOUT_MAGIC.len()
            || &raw[..PENDING_LOGOUT_MAGIC.len()] != PENDING_LOGOUT_MAGIC
        {
            let _ = fs::remove_file(&pending_path);
            return Ok(Vec::new());
        }
        match dpapi_unprotect(&raw[PENDING_LOGOUT_MAGIC.len()..]) {
            Ok(mut plain) => {
                let parsed = serde_json::from_slice::<Vec<PendingLogoutRevocation>>(&plain)
                    .unwrap_or_default();
                zeroize_bytes(&mut plain);
                Ok(parsed)
            }
            Err(DpapiError::PermanentCorruption(_)) => {
                let _ = fs::remove_file(&pending_path);
                Ok(Vec::new())
            }
            Err(DpapiError::TemporarilyUnavailable(msg)) => Err(msg),
        }
    }

    fn load_pending_logouts_unlocked(vault_path: &Path) -> Vec<PendingLogoutRevocation> {
        load_pending_logouts_strict(vault_path).unwrap_or_default()
    }

    fn save_pending_logouts_unlocked(
        vault_path: &Path,
        items: &[PendingLogoutRevocation],
    ) -> Result<(), String> {
        let pending_path = pending_logout_path_for(vault_path);
        if items.is_empty() {
            if pending_path.exists() {
                let _ = fs::remove_file(&pending_path);
            }
            return Ok(());
        }
        if let Some(parent) = pending_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating pending logout dir: {e}"))?;
        }
        let mut json_bytes = serde_json::to_vec(items)
            .map_err(|e| format!("Failed serializing pending logouts: {e}"))?;
        let protected = dpapi_protect(&json_bytes);
        zeroize_bytes(&mut json_bytes);
        let protected = protected?;
        let mut out = Vec::with_capacity(PENDING_LOGOUT_MAGIC.len() + protected.len());
        out.extend_from_slice(PENDING_LOGOUT_MAGIC);
        out.extend_from_slice(&protected);
        let tmp = unique_sibling_temp_path(&pending_path);
        if let Err(err) = fs::write(&tmp, &out) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed writing pending logout file: {err}"));
        }
        if let Err(err) = atomic_replace_file(
            &tmp,
            &pending_path,
            DEFAULT_MAX_TRANSIENT_RETRIES,
            DEFAULT_RETRY_BASE_DELAY_MS,
        ) {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
        Ok(())
    }

    pub fn pending_logout_count_with_mutex(vault_path: &Path, vault_mutex_name: &str) -> usize {
        let _vault_lock =
            crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 5_000).ok();
        load_pending_logouts_unlocked(vault_path).len()
    }

    /// Atomically captures the current session's tokens, enqueues a DPAPI-encrypted pending
    /// logout revocation (if a refresh token & server URL are available), bumps `auth_generation`,
    /// and clears `auth_tokens.dpapi` — THEN attempts immediate server revocation outside the vault
    /// lock so offline logouts never revive the session and flush automatically on reconnect.
    pub fn logout_and_revoke_at_path_with_io<F>(
        vault_path: &Path,
        server_url: Option<&str>,
        device_id: Option<&str>,
        all_devices: bool,
        vault_mutex_name: &str,
        post_logout: F,
    ) -> super::NativeLogoutResult
    where
        F: FnMut(&str, Option<&str>, &str) -> Result<crate::windows_http::HttpResponse, String>,
    {
        logout_and_revoke_at_path_with_hook(
            vault_path,
            server_url,
            device_id,
            all_devices,
            vault_mutex_name,
            || {},
            post_logout,
        )
    }

    pub fn logout_and_revoke_at_path_with_hook<H, F>(
        vault_path: &Path,
        server_url: Option<&str>,
        device_id: Option<&str>,
        all_devices: bool,
        vault_mutex_name: &str,
        on_local_cleared: H,
        mut post_logout: F,
    ) -> super::NativeLogoutResult
    where
        H: FnOnce(),
        F: FnMut(&str, Option<&str>, &str) -> Result<crate::windows_http::HttpResponse, String>,
    {
        let resolved_url = server_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string());
        let resolved_device = device_id
            .map(str::trim)
            .filter(|s| s.len() >= 8 && s.len() <= 80)
            .map(|s| s.to_string());

        let (captured_access, queued_entry_id, new_gen) = {
            let _vault_lock =
                crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 10_000)
                    .ok();
            let loaded = load_tokens_unlocked_with_unprotect(
                vault_path,
                dpapi_unprotect,
                DEFAULT_MAX_TRANSIENT_RETRIES,
                DEFAULT_RETRY_BASE_DELAY_MS,
            );
            let mut access_for_immediate: Option<String> = None;
            let mut new_entry_id: Option<String> = None;

            if let (Some(tokens), Some(srv)) = (loaded.tokens, resolved_url.clone()) {
                access_for_immediate = Some(tokens.access_token.clone());
                let now_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
                let id = format!("logout-{}-{now_ms}-{seq}", std::process::id());
                if let Ok(mut queue) = load_pending_logouts_strict(vault_path) {
                    queue.retain(|e| e.refresh_token != tokens.refresh_token);
                    queue.push(PendingLogoutRevocation {
                        id: id.clone(),
                        server_url: srv,
                        refresh_token: tokens.refresh_token,
                        device_id: resolved_device.clone(),
                        all_devices,
                        created_at_ms: now_ms,
                    });
                    if queue.len() > MAX_PENDING_LOGOUT_REVOCATIONS {
                        let excess = queue.len() - MAX_PENDING_LOGOUT_REVOCATIONS;
                        queue.drain(0..excess);
                    }
                    let _ = save_pending_logouts_unlocked(vault_path, &queue);
                    new_entry_id = Some(id);
                }
            }

            let cleared = clear_tokens_unlocked(vault_path);
            (access_for_immediate, new_entry_id, cleared.auth_generation)
        };

        // Run local per-account cleanup immediately AFTER vault wipe and BEFORE the blocking
        // up-to-10s HTTP revocation call so a rapid Account B login can never be wiped!
        on_local_cleared();

        let (flushed_ids, last_err) = flush_pending_logout_revocations_with_io(
            vault_path,
            vault_mutex_name,
            queued_entry_id
                .as_deref()
                .zip(captured_access.as_deref()),
            &mut post_logout,
        );

        let revoked_on_server = match queued_entry_id.as_deref() {
            Some(id) => flushed_ids.iter().any(|done| done == id),
            None => true,
        };
        let queued_offline = queued_entry_id.is_some() && !revoked_on_server;

        super::NativeLogoutResult {
            supported: true,
            revoked_on_server,
            queued_offline,
            auth_generation: new_gen,
            error: if queued_offline { last_err } else { None },
        }
    }

    pub fn flush_pending_logout_revocations_with_io<F>(
        vault_path: &Path,
        vault_mutex_name: &str,
        immediate_bearer: Option<(&str, &str)>,
        post_logout: &mut F,
    ) -> (Vec<String>, Option<String>)
    where
        F: FnMut(&str, Option<&str>, &str) -> Result<crate::windows_http::HttpResponse, String>,
    {
        let snapshot = {
            let _vault_lock =
                crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 5_000).ok();
            load_pending_logouts_unlocked(vault_path)
        };
        if snapshot.is_empty() {
            return (Vec::new(), None);
        }

        let mut completed_ids: Vec<String> = Vec::new();
        let mut last_error: Option<String> = None;

        for entry in snapshot {
            let mut payload = serde_json::json!({
                "refreshToken": entry.refresh_token,
                "allDevices": entry.all_devices,
            });
            if let Some(dev_id) = entry
                .device_id
                .as_deref()
                .map(str::trim)
                .filter(|s| s.len() >= 8 && s.len() <= 80)
            {
                payload["deviceId"] = serde_json::Value::String(dev_id.to_string());
            }
            let body = payload.to_string();
            let bearer = immediate_bearer
                .filter(|(id, _)| *id == entry.id)
                .map(|(_, tok)| tok);
            let url = format!("{}/api/auth/logout", entry.server_url.trim_end_matches('/'));
            match post_logout(&url, bearer, &body) {
                Ok(resp) if (200..300).contains(&resp.status) => {
                    completed_ids.push(entry.id);
                }
                Ok(resp) if matches!(resp.status, 400 | 401 | 403 | 404) => {
                    // Token is already revoked, expired, or invalid — terminal, drop from queue
                    completed_ids.push(entry.id);
                }
                Ok(resp) => {
                    // 408 / 429 / 5xx — keep queued for retry on reconnect
                    last_error = Some(format!("Server logout deferred (HTTP {})", resp.status));
                }
                Err(err) => {
                    last_error = Some(err);
                }
            }
        }

        if !completed_ids.is_empty() {
            let _vault_lock =
                crate::windows_http::WindowsNamedMutexGuard::acquire(vault_mutex_name, 5_000).ok();
            if let Ok(mut current) = load_pending_logouts_strict(vault_path) {
                current.retain(|e| !completed_ids.iter().any(|done| done == &e.id));
                let _ = save_pending_logouts_unlocked(vault_path, &current);
            }
        }

        (completed_ids, last_error)
    }

    pub fn flush_pending_logout_revocations(vault_path: &Path) -> usize {
        let mut post = |url: &str, bearer: Option<&str>, body: &str| {
            crate::windows_http::http_request("POST", url, bearer, Some(body), 10_000)
        };
        let (done, _) = flush_pending_logout_revocations_with_io(
            vault_path,
            auth_vault_mutex_name(),
            None,
            &mut post,
        );
        done.len()
    }

    pub fn logout_and_revoke_at_path(
        vault_path: &Path,
        server_url: Option<&str>,
        device_id: Option<&str>,
        all_devices: bool,
    ) -> super::NativeLogoutResult {
        logout_and_revoke_at_path_with_local_hook(vault_path, server_url, device_id, all_devices, || {})
    }

    pub fn logout_and_revoke_at_path_with_local_hook<H: FnOnce()>(
        vault_path: &Path,
        server_url: Option<&str>,
        device_id: Option<&str>,
        all_devices: bool,
        on_local_cleared: H,
    ) -> super::NativeLogoutResult {
        logout_and_revoke_at_path_with_hook(
            vault_path,
            server_url,
            device_id,
            all_devices,
            auth_vault_mutex_name(),
            on_local_cleared,
            |url, bearer, body| {
                crate::windows_http::http_request("POST", url, bearer, Some(body), 10_000)
            },
        )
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
    /// `--sync-agent` background process using two-tier Windows Named Mutexes + persisted
    /// `auth_generation` compare-and-swap (CAS):
    /// 1) `refresh_mutex_name` serializes concurrent refreshes (single-flight).
    /// 2) `vault_mutex_name` is held ONLY around fast disk/DPAPI reads & writes (NEVER across HTTP)
    ///    so explicit logout (`clear_tokens_at_path`) and account switches (`save_tokens_to_path`)
    ///    execute immediately without blocking on slow HTTP, bump `auth_generation`, and cause
    ///    any in-flight refresh to discard stale tokens/401-clears on CAS mismatch.
    pub fn refresh_tokens_locked_with_io<F>(
        vault_path: &Path,
        server_url: &str,
        device_id: Option<&str>,
        failed_access_token: Option<&str>,
        failed_refresh_token: Option<&str>,
        refresh_mutex_name: &str,
        vault_mutex_name: &str,
        mut post_refresh: F,
    ) -> super::NativeAuthRefreshResult
    where
        F: FnMut(&str, &str) -> Result<crate::windows_http::HttpResponse, String>,
    {
        let _refresh_lock = match crate::windows_http::WindowsNamedMutexGuard::acquire(
            refresh_mutex_name,
            15_000,
        ) {
            Ok(g) => g,
            Err(err) => {
                let gen_now = read_auth_generation_unlocked(vault_path);
                return super::NativeAuthRefreshResult {
                    supported: true,
                    refreshed: false,
                    auth_rejected: false,
                    access_token: None,
                    refresh_token: None,
                    expires_in_seconds: 900,
                    native_refresh_managed: false,
                    auth_generation: gen_now,
                    error: Some(err),
                };
            }
        };

        // Phase 1 (under short VaultMutex): read current tokens + persisted auth_generation
        let (loaded, gen_before) = {
            let _vault_lock = match crate::windows_http::WindowsNamedMutexGuard::acquire(
                vault_mutex_name,
                10_000,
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
                        native_refresh_managed: false,
                        auth_generation: 0,
                        error: Some(err),
                    };
                }
            };
            let loaded = load_tokens_unlocked_with_unprotect(
                vault_path,
                dpapi_unprotect,
                DEFAULT_MAX_TRANSIENT_RETRIES,
                DEFAULT_RETRY_BASE_DELAY_MS,
            );
            let gen_now = loaded.auth_generation;
            (loaded, gen_now)
        };

        if loaded.temporarily_unavailable {
            return super::NativeAuthRefreshResult {
                supported: true,
                refreshed: false,
                auth_rejected: false,
                access_token: None,
                refresh_token: None,
                expires_in_seconds: 900,
                native_refresh_managed: false,
                auth_generation: gen_before,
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
                    native_refresh_managed: false,
                    auth_generation: gen_before,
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
                native_refresh_managed: false,
                auth_generation: gen_before,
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
                native_refresh_managed: false,
                auth_generation: gen_before,
                error: Some("Server URL not configured".into()),
            };
        }

        // Phase 2 (OUTSIDE VaultMutex): perform network refresh so logout / account-switch is never blocked
        let body = build_windows_refresh_request_body(&current.refresh_token, device_id);
        let refresh_url = format!("{base}/api/auth/refresh");
        match post_refresh(&refresh_url, &body) {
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
                            // Phase 3 (under short VaultMutex): CAS verify auth_generation & vault presence!
                            let _vault_lock = match crate::windows_http::WindowsNamedMutexGuard::acquire(
                                vault_mutex_name,
                                10_000,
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
                                        native_refresh_managed: false,
                                        auth_generation: gen_before,
                                        error: Some(err),
                                    };
                                }
                            };
                            let gen_after = read_auth_generation_unlocked(vault_path);
                            if gen_after != gen_before || !vault_path.exists() {
                                // Logout or account switch occurred while HTTP refresh was in flight!
                                // NEVER write stale Account A tokens back to disk — AND enqueue the
                                // orphaned rotated `next_refresh` for server logout revocation so it
                                // does not remain live on the server.
                                let now_ms = SystemTime::now()
                                    .duration_since(UNIX_EPOCH)
                                    .map(|d| d.as_millis() as u64)
                                    .unwrap_or(0);
                                let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
                                if let Ok(mut queue) = load_pending_logouts_strict(vault_path) {
                                    if !queue.iter().any(|e| e.refresh_token == next_refresh) {
                                        queue.push(PendingLogoutRevocation {
                                            id: format!("logout-orphan-{}-{now_ms}-{seq}", std::process::id()),
                                            server_url: server_url.trim().trim_end_matches('/').to_string(),
                                            refresh_token: next_refresh,
                                            device_id: device_id
                                                .map(str::trim)
                                                .filter(|s| s.len() >= 8 && s.len() <= 80)
                                                .map(str::to_string),
                                            all_devices: false,
                                            created_at_ms: now_ms,
                                        });
                                        if queue.len() > MAX_PENDING_LOGOUT_REVOCATIONS {
                                            let excess = queue.len() - MAX_PENDING_LOGOUT_REVOCATIONS;
                                            queue.drain(0..excess);
                                        }
                                        let _ = save_pending_logouts_unlocked(vault_path, &queue);
                                    }
                                }
                                return super::NativeAuthRefreshResult {
                                    supported: true,
                                    refreshed: false,
                                    auth_rejected: false,
                                    access_token: None,
                                    refresh_token: None,
                                    expires_in_seconds: 900,
                                    native_refresh_managed: false,
                                    auth_generation: gen_after,
                                    error: Some(
                                        "Refresh discarded because auth session changed during refresh"
                                            .into(),
                                    ),
                                };
                            }

                            let next_tokens = StoredAuthTokens {
                                access_token: next_access.clone(),
                                refresh_token: next_refresh.clone(),
                                expires_in_seconds: expires_in,
                            };
                            if let Err(save_err) = save_tokens_unlocked_with_ops(
                                vault_path,
                                &next_tokens,
                                dpapi_protect,
                                dpapi_unprotect,
                                DEFAULT_MAX_TRANSIENT_RETRIES,
                                DEFAULT_RETRY_BASE_DELAY_MS,
                                false,
                            ) {
                                return super::NativeAuthRefreshResult {
                                    supported: true,
                                    refreshed: false,
                                    auth_rejected: false,
                                    access_token: None,
                                    refresh_token: None,
                                    expires_in_seconds: 900,
                                    native_refresh_managed: false,
                                    auth_generation: gen_after,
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
                                native_refresh_managed: false,
                                auth_generation: gen_after,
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
                        native_refresh_managed: false,
                        auth_generation: gen_before,
                        error: Some("Malformed token refresh response".into()),
                    }
                } else {
                    // Only 401/403 confirm token rejection; transient 400/408/429/5xx preserve DPAPI vault!
                    let rejected = is_windows_refresh_auth_rejected(resp.status);
                    let mut final_gen = gen_before;
                    let mut effective_rejected = rejected;
                    if rejected {
                        match crate::windows_http::WindowsNamedMutexGuard::acquire(
                            vault_mutex_name,
                            10_000,
                        ) {
                            Ok(_vault_lock) => {
                                let gen_after = read_auth_generation_unlocked(vault_path);
                                if gen_after == gen_before {
                                    final_gen = clear_tokens_unlocked(vault_path).auth_generation;
                                } else {
                                    // A newer session (e.g. Account B) already replaced the vault:
                                    // NEVER wipe Account B's tokens due to Account A's late 401!
                                    final_gen = gen_after;
                                    effective_rejected = false;
                                }
                            }
                            Err(_) => {
                                // Mutex timed out: cannot prove Account B hasn't replaced the vault,
                                // so NEVER return `auth_rejected: true` to WebView!
                                effective_rejected = false;
                            }
                        }
                    }
                    super::NativeAuthRefreshResult {
                        supported: true,
                        refreshed: false,
                        auth_rejected: effective_rejected,
                        access_token: None,
                        refresh_token: None,
                        expires_in_seconds: 900,
                        native_refresh_managed: false,
                        auth_generation: final_gen,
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
                    native_refresh_managed: false,
                    auth_generation: gen_before,
                    error: Some(net_err),
                }
            }
        }
    }

    pub fn refresh_tokens_locked(
        vault_path: &Path,
        server_url: &str,
        failed_access_token: Option<&str>,
        failed_refresh_token: Option<&str>,
    ) -> super::NativeAuthRefreshResult {
        let device_id = crate::config::load_config()
            .device_id
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 8 && s.len() <= 80);
        refresh_tokens_locked_with_io(
            vault_path,
            server_url,
            device_id.as_deref(),
            failed_access_token,
            failed_refresh_token,
            auth_refresh_mutex_name(),
            auth_vault_mutex_name(),
            |url, body| crate::windows_http::http_request("POST", url, None, Some(body), 15_000),
        )
    }

    pub(crate) fn build_windows_refresh_request_body(
        refresh_token: &str,
        device_id: Option<&str>,
    ) -> String {
        let mut payload = serde_json::json!({ "refreshToken": refresh_token });
        if let Some(id) = device_id.map(str::trim).filter(|s| s.len() >= 8 && s.len() <= 80) {
            payload["deviceId"] = serde_json::Value::String(id.to_string());
        }
        payload.to_string()
    }

    pub(crate) fn is_windows_refresh_auth_rejected(http_status: u16) -> bool {
        matches!(http_status, 401 | 403)
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::windows_dpapi::*;
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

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

    #[test]
    fn windows_refresh_includes_device_id_and_preserves_vault_on_http_400() {
        let body = build_windows_refresh_request_body("rt-abc", Some("dev-desk-win11-01"));
        let parsed: serde_json::Value = serde_json::from_str(&body).expect("valid json");
        assert_eq!(parsed["refreshToken"].as_str(), Some("rt-abc"));
        assert_eq!(parsed["deviceId"].as_str(), Some("dev-desk-win11-01"));

        let body_no_dev = build_windows_refresh_request_body("rt-abc", None);
        let parsed_no_dev: serde_json::Value =
            serde_json::from_str(&body_no_dev).expect("valid json");
        assert!(parsed_no_dev.get("deviceId").is_none());

        assert!(!is_windows_refresh_auth_rejected(400));
        assert!(!is_windows_refresh_auth_rejected(408));
        assert!(!is_windows_refresh_auth_rejected(429));
        assert!(!is_windows_refresh_auth_rejected(503));
        assert!(is_windows_refresh_auth_rejected(401));
        assert!(is_windows_refresh_auth_rejected(403));
    }

    fn unique_test_mutexes(label: &str) -> (String, String) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        (
            format!("Local\\PaneTestRefresh_{label}_{pid}_{nanos}"),
            format!("Local\\PaneTestVault_{label}_{pid}_{nanos}"),
        )
    }

    fn cleanup_test_vault_files(path: &Path) {
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(auth_generation_path_for(path));
        let _ = fs::remove_file(pending_logout_path_for(path));
    }

    fn make_ok_refresh_response(access: &str, refresh: &str) -> crate::windows_http::HttpResponse {
        crate::windows_http::HttpResponse {
            status: 200,
            body: serde_json::json!({
                "tokens": {
                    "accessToken": access,
                    "refreshToken": refresh,
                    "expiresInSeconds": 900
                }
            })
            .to_string()
            .into_bytes(),
        }
    }

    #[test]
    fn phase_c_problem2_delayed_refresh_never_restores_tokens_after_logout() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let path = unique_test_path("p2-logout-race");
        let (refresh_mtx, vault_mtx) = unique_test_mutexes("p2_logout_race");
        let acct_a = StoredAuthTokens {
            access_token: "jwt.acctA.v1".into(),
            refresh_token: "rt.acctA.v1".into(),
            expires_in_seconds: 900,
        };
        let saved = save_tokens_to_path_with_mutex(&path, &acct_a, &vault_mtx).expect("save A");
        assert!(saved.auth_generation >= 1);

        let entered_http = Arc::new(Barrier::new(2));
        let release_http = Arc::new(Barrier::new(2));

        let t_path = path.clone();
        let t_refresh_mtx = refresh_mtx.clone();
        let t_vault_mtx = vault_mtx.clone();
        let t_entered = Arc::clone(&entered_http);
        let t_release = Arc::clone(&release_http);

        // 1. Refresh starts in background thread (simulating --sync-agent)
        let handle = thread::spawn(move || {
            refresh_tokens_locked_with_io(
                &t_path,
                "http://127.0.0.1:4100",
                Some("dev-win-acct-a-01"),
                Some("jwt.acctA.v1"),
                Some("rt.acctA.v1"),
                &t_refresh_mtx,
                &t_vault_mtx,
                |_url, _body| {
                    // 2. HTTP response is delayed while logout executes
                    t_entered.wait();
                    t_release.wait();
                    Ok(make_ok_refresh_response("jwt.acctA.v2", "rt.acctA.v2"))
                },
            )
        });

        // Wait until refresh is mid-flight inside HTTP
        entered_http.wait();

        // 3. Logout runs immediately on main thread (must NOT block on HTTP) and bumps generation
        let cleared = clear_tokens_at_path_with_mutex(&path, &vault_mtx);
        assert!(cleared.cleared);
        assert_eq!(cleared.auth_generation, saved.auth_generation + 1);
        assert!(!path.exists());

        // 4. HTTP response now arrives and refresh attempts to commit Account A v2
        release_http.wait();
        let refresh_res = handle.join().expect("refresh thread");
        assert!(!refresh_res.refreshed);
        assert!(!refresh_res.auth_rejected);
        assert_eq!(refresh_res.access_token, None);
        assert_eq!(refresh_res.refresh_token, None);
        assert_eq!(refresh_res.auth_generation, cleared.auth_generation);

        // 5. Real DPAPI vault on disk MUST remain completely empty!
        assert!(!path.exists());
        let final_load = load_tokens_from_path_with_mutex(&path, &vault_mtx);
        assert_eq!(final_load.tokens, None);
        assert_eq!(final_load.auth_generation, cleared.auth_generation);

        cleanup_test_vault_files(&path);
    }

    #[test]
    fn phase_c_problem2_account_a_refresh_never_overwrites_or_deletes_account_b_vault() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        // Subtest A: Account A refresh returns HTTP 200 after Account B logged in -> B stays intact
        {
            let path = unique_test_path("p2-switch-200");
            let (refresh_mtx, vault_mtx) = unique_test_mutexes("p2_switch_200");
            let acct_a = StoredAuthTokens {
                access_token: "jwt.acctA.orig".into(),
                refresh_token: "rt.acctA.orig".into(),
                expires_in_seconds: 900,
            };
            let acct_b = StoredAuthTokens {
                access_token: "jwt.acctB.live".into(),
                refresh_token: "rt.acctB.live".into(),
                expires_in_seconds: 900,
            };
            save_tokens_to_path_with_mutex(&path, &acct_a, &vault_mtx).expect("save A");

            let entered_http = Arc::new(Barrier::new(2));
            let release_http = Arc::new(Barrier::new(2));

            let t_path = path.clone();
            let t_rm = refresh_mtx.clone();
            let t_vm = vault_mtx.clone();
            let t_entered = Arc::clone(&entered_http);
            let t_release = Arc::clone(&release_http);

            let handle = thread::spawn(move || {
                refresh_tokens_locked_with_io(
                    &t_path,
                    "http://127.0.0.1:4100",
                    Some("dev-win-a"),
                    Some("jwt.acctA.orig"),
                    Some("rt.acctA.orig"),
                    &t_rm,
                    &t_vm,
                    |_url, _body| {
                        t_entered.wait();
                        t_release.wait();
                        Ok(make_ok_refresh_response("jwt.acctA.rotated", "rt.acctA.rotated"))
                    },
                )
            });

            entered_http.wait();
            clear_tokens_at_path_with_mutex(&path, &vault_mtx);
            let saved_b = save_tokens_to_path_with_mutex(&path, &acct_b, &vault_mtx).expect("save B");
            release_http.wait();

            let res = handle.join().expect("thread");
            assert!(!res.refreshed);
            let loaded = load_tokens_from_path_with_mutex(&path, &vault_mtx);
            assert_eq!(loaded.tokens, Some(acct_b));
            assert_eq!(loaded.auth_generation, saved_b.auth_generation);
            cleanup_test_vault_files(&path);
        }

        // Subtest B: Account A refresh returns HTTP 401 after Account B logged in -> B MUST NOT be wiped!
        {
            let path = unique_test_path("p2-switch-401");
            let (refresh_mtx, vault_mtx) = unique_test_mutexes("p2_switch_401");
            let acct_a = StoredAuthTokens {
                access_token: "jwt.acctA.old".into(),
                refresh_token: "rt.acctA.old".into(),
                expires_in_seconds: 900,
            };
            let acct_b = StoredAuthTokens {
                access_token: "jwt.acctB.protected".into(),
                refresh_token: "rt.acctB.protected".into(),
                expires_in_seconds: 900,
            };
            save_tokens_to_path_with_mutex(&path, &acct_a, &vault_mtx).expect("save A");

            let entered_http = Arc::new(Barrier::new(2));
            let release_http = Arc::new(Barrier::new(2));

            let t_path = path.clone();
            let t_rm = refresh_mtx.clone();
            let t_vm = vault_mtx.clone();
            let t_entered = Arc::clone(&entered_http);
            let t_release = Arc::clone(&release_http);

            let handle = thread::spawn(move || {
                refresh_tokens_locked_with_io(
                    &t_path,
                    "http://127.0.0.1:4100",
                    Some("dev-win-a"),
                    Some("jwt.acctA.old"),
                    Some("rt.acctA.old"),
                    &t_rm,
                    &t_vm,
                    |_url, _body| {
                        t_entered.wait();
                        t_release.wait();
                        Ok(crate::windows_http::HttpResponse {
                            status: 401,
                            body: br#"{"error":"revoked"}"#.to_vec(),
                        })
                    },
                )
            });

            entered_http.wait();
            clear_tokens_at_path_with_mutex(&path, &vault_mtx);
            save_tokens_to_path_with_mutex(&path, &acct_b, &vault_mtx).expect("save B");
            release_http.wait();

            let res = handle.join().expect("thread");
            assert!(!res.auth_rejected);
            let loaded = load_tokens_from_path_with_mutex(&path, &vault_mtx);
            assert_eq!(loaded.tokens, Some(acct_b));
            cleanup_test_vault_files(&path);
        }
    }

    #[test]
    fn phase_c_problem2_concurrent_gui_and_sync_agent_single_flight_and_error_recovery() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};
        use std::thread;

        // 1. Concurrent GUI + two sync-agent callers hit 401 together -> ONLY ONE HTTP call executes!
        let path = unique_test_path("p2-singleflight");
        let (refresh_mtx, vault_mtx) = unique_test_mutexes("p2_singleflight");
        let initial = StoredAuthTokens {
            access_token: "jwt.shared.v1".into(),
            refresh_token: "rt.shared.v1".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path_with_mutex(&path, &initial, &vault_mtx).expect("save v1");

        let start_barrier = Arc::new(Barrier::new(3));
        let http_calls = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..3 {
            let p = path.clone();
            let rm = refresh_mtx.clone();
            let vm = vault_mtx.clone();
            let b = Arc::clone(&start_barrier);
            let calls = Arc::clone(&http_calls);
            handles.push(thread::spawn(move || {
                b.wait();
                refresh_tokens_locked_with_io(
                    &p,
                    "http://127.0.0.1:4100",
                    Some("dev-win-shared-01"),
                    Some("jwt.shared.v1"),
                    Some("rt.shared.v1"),
                    &rm,
                    &vm,
                    |_url, _body| {
                        calls.fetch_add(1, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(60));
                        Ok(make_ok_refresh_response("jwt.shared.v2", "rt.shared.v2"))
                    },
                )
            }));
        }

        for h in handles {
            let res = h.join().expect("caller thread");
            assert!(res.refreshed);
            assert_eq!(res.access_token.as_deref(), Some("jwt.shared.v2"));
            assert_eq!(res.refresh_token.as_deref(), Some("rt.shared.v2"));
        }
        assert_eq!(http_calls.load(Ordering::SeqCst), 1);

        // 2. Network error during refresh preserves valid DPAPI v2 tokens untouched
        let net_err_res = refresh_tokens_locked_with_io(
            &path,
            "http://127.0.0.1:4100",
            Some("dev-win-shared-01"),
            Some("jwt.shared.v2"),
            Some("rt.shared.v2"),
            &refresh_mtx,
            &vault_mtx,
            |_url, _body| Err("Simulated TCP reset".into()),
        );
        assert!(!net_err_res.refreshed);
        assert!(!net_err_res.auth_rejected);
        assert_eq!(
            load_tokens_from_path_with_mutex(&path, &vault_mtx)
                .tokens
                .as_ref()
                .map(|t| t.refresh_token.as_str()),
            Some("rt.shared.v2")
        );

        // 3. Aborted/panicked refresh releases Win32 mutex cleanly and leaves DPAPI intact
        let p_abort = path.clone();
        let rm_abort = refresh_mtx.clone();
        let vm_abort = vault_mtx.clone();
        let panic_res = std::panic::catch_unwind(move || {
            let _ = refresh_tokens_locked_with_io(
                &p_abort,
                "http://127.0.0.1:4100",
                Some("dev-win-shared-01"),
                Some("jwt.shared.v2"),
                Some("rt.shared.v2"),
                &rm_abort,
                &vm_abort,
                |_url, _body| panic!("Simulated abrupt refresh crash"),
            );
        });
        assert!(panic_res.is_err());
        // Mutex is still acquirable and valid v2 tokens can still refresh to v3!
        let after_abort = refresh_tokens_locked_with_io(
            &path,
            "http://127.0.0.1:4100",
            Some("dev-win-shared-01"),
            Some("jwt.shared.v2"),
            Some("rt.shared.v2"),
            &refresh_mtx,
            &vault_mtx,
            |_url, _body| Ok(make_ok_refresh_response("jwt.shared.v3", "rt.shared.v3")),
        );
        assert!(after_abort.refreshed);
        assert_eq!(after_abort.refresh_token.as_deref(), Some("rt.shared.v3"));

        // 4. Refresh immediately BEFORE logout commits v4, then logout clears; refresh AFTER logout makes 0 HTTP calls
        let pre_logout = refresh_tokens_locked_with_io(
            &path,
            "http://127.0.0.1:4100",
            Some("dev-win-shared-01"),
            Some("jwt.shared.v3"),
            Some("rt.shared.v3"),
            &refresh_mtx,
            &vault_mtx,
            |_url, _body| Ok(make_ok_refresh_response("jwt.shared.v4", "rt.shared.v4")),
        );
        assert!(pre_logout.refreshed);
        clear_tokens_at_path_with_mutex(&path, &vault_mtx);

        let mut post_logout_http = 0usize;
        let post_logout = refresh_tokens_locked_with_io(
            &path,
            "http://127.0.0.1:4100",
            Some("dev-win-shared-01"),
            Some("jwt.shared.v4"),
            Some("rt.shared.v4"),
            &refresh_mtx,
            &vault_mtx,
            |_url, _body| {
                post_logout_http += 1;
                Ok(make_ok_refresh_response("jwt.never", "rt.never"))
            },
        );
        assert_eq!(post_logout_http, 0);
        assert!(!post_logout.refreshed);
        assert!(post_logout.auth_rejected);
        assert!(!path.exists());

        cleanup_test_vault_files(&path);
    }

    #[test]
    fn phase_c_problem4_windows_offline_logout_queues_dpapi_revocation_without_reviving_session_or_touching_acct_b() {
        let path = unique_test_path("p4-offline-logout");
        let (_refresh_mtx, vault_mtx) = unique_test_mutexes("p4_offline_logout");
        let acct_a = StoredAuthTokens {
            access_token: "jwt.acctA.expired".into(),
            refresh_token: "rt_acctA_secret_to_revoke_999".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path_with_mutex(&path, &acct_a, &vault_mtx).expect("save A");

        // 1. Logout while server is unreachable (offline)
        let offline_res = logout_and_revoke_at_path_with_io(
            &path,
            Some("http://127.0.0.1:4100"),
            Some("dev-win-acct-a-401"),
            false,
            &vault_mtx,
            |_url, _bearer, _body| Err("Network unreachable".into()),
        );
        assert!(offline_res.supported);
        assert!(!offline_res.revoked_on_server);
        assert!(offline_res.queued_offline);

        // Vault MUST already be cleared (session CANNOT be revived!)
        assert!(!path.exists());
        assert_eq!(load_tokens_from_path_with_mutex(&path, &vault_mtx).tokens, None);
        assert_eq!(pending_logout_count_with_mutex(&path, &vault_mtx), 1);

        // Pending logout file on disk MUST be DPAPI-encrypted (zero plaintext refresh token!)
        let pending_file = pending_logout_path_for(&path);
        let raw_pending = fs::read(&pending_file).expect("read pending file");
        assert!(!String::from_utf8_lossy(&raw_pending).contains("rt_acctA_secret_to_revoke_999"));

        // 2. Account B logs in immediately on the same installation before reconnect
        let acct_b = StoredAuthTokens {
            access_token: "jwt.acctB.active".into(),
            refresh_token: "rt.acctB.active".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path_with_mutex(&path, &acct_b, &vault_mtx).expect("save B");

        // 3. Server reconnects -> flush sends Account A's revocation with refreshToken + deviceId
        let mut flushed_bodies: Vec<String> = Vec::new();
        let (done_ids, err) = flush_pending_logout_revocations_with_io(
            &path,
            &vault_mtx,
            None,
            &mut |_url, bearer, body| {
                assert!(bearer.is_none());
                flushed_bodies.push(body.to_string());
                Ok(crate::windows_http::HttpResponse {
                    status: 200,
                    body: br#"{"ok":true}"#.to_vec(),
                })
            },
        );
        assert!(err.is_none());
        assert_eq!(done_ids.len(), 1);
        assert_eq!(flushed_bodies.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(&flushed_bodies[0]).expect("json");
        assert_eq!(
            parsed["refreshToken"].as_str(),
            Some("rt_acctA_secret_to_revoke_999")
        );
        assert_eq!(parsed["deviceId"].as_str(), Some("dev-win-acct-a-401"));
        assert_eq!(pending_logout_count_with_mutex(&path, &vault_mtx), 0);
        assert!(!pending_file.exists());

        // Account B's live vault MUST remain 100% untouched!
        assert_eq!(
            load_tokens_from_path_with_mutex(&path, &vault_mtx).tokens,
            Some(acct_b)
        );

        cleanup_test_vault_files(&path);
    }

    #[test]
    fn self_audit_queues_orphaned_rotated_refresh_token_when_logout_occurs_mid_refresh() {
        use windows_dpapi::{
            clear_tokens_at_path_with_mutex, load_tokens_from_path_with_mutex,
            pending_logout_count_with_mutex, refresh_tokens_locked_with_io,
            save_tokens_to_path_with_mutex,
        };
        let (refresh_mtx, vault_mtx) = unique_test_mutexes("orphan_mid_refresh");
        let path = std::env::temp_dir().join(format!(
            "pane-self-audit-orphan-{}-{}.dpapi",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));

        let acct_a = StoredAuthTokens {
            access_token: "at_a_old".into(),
            refresh_token: "rt_a_old_111111111111".into(),
            expires_in_seconds: 900,
        };
        save_tokens_to_path_with_mutex(&path, &acct_a, &vault_mtx).expect("save A");

        let res = refresh_tokens_locked_with_io(
            &path,
            "http://127.0.0.1:4100",
            Some("dev-win-orphan-01"),
            Some("at_a_old"),
            Some("rt_a_old_111111111111"),
            &refresh_mtx,
            &vault_mtx,
            |_url, _body| {
                // Simulate logout completing while HTTP /api/auth/refresh was in flight!
                clear_tokens_at_path_with_mutex(&path, &vault_mtx);
                Ok(crate::windows_http::HttpResponse {
                    status: 200,
                    body: br#"{"tokens":{"accessToken":"at_a_rotated","refreshToken":"rt_a_rotated_22222222","expiresInSeconds":900}}"#.to_vec(),
                })
            },
        );
        assert!(!res.refreshed);
        // Active vault MUST stay cleared (never revived!)
        assert!(load_tokens_from_path_with_mutex(&path, &vault_mtx).tokens.is_none());
        // Orphaned rotated `rt_a_rotated_22222222` MUST be queued for server revocation!
        assert_eq!(pending_logout_count_with_mutex(&path, &vault_mtx), 1);

        cleanup_test_vault_files(&path);
    }
}
