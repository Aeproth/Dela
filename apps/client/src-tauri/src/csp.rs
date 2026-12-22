use std::net::{Ipv4Addr, Ipv6Addr};
use tauri::Url;

/// Optional build-time default server URL (used only when no runtime server URL is saved).
pub fn build_default_server_url() -> Option<&'static str> {
    option_env!("PANE_DEFAULT_SERVER_URL")
        .or(option_env!("VITE_API_BASE_URL"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Default local isolated test server URL for desktop debug test builds ONLY.
/// Strictly returns `None` in all release builds and on Android.
pub fn default_debug_server_url() -> Option<&'static str> {
    #[cfg(all(debug_assertions, not(target_os = "android")))]
    {
        Some("http://127.0.0.1:4100")
    }
    #[cfg(not(all(debug_assertions, not(target_os = "android"))))]
    {
        None
    }
}

fn is_invisible_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{200B}' // ZERO WIDTH SPACE
            | '\u{200C}' // ZERO WIDTH NON-JOINER
            | '\u{200D}' // ZERO WIDTH JOINER
            | '\u{200E}' // LEFT-TO-RIGHT MARK
            | '\u{200F}' // RIGHT-TO-LEFT MARK
            | '\u{2060}' // WORD JOINER
            | '\u{FEFF}' // ZERO WIDTH NO-BREAK SPACE / BOM
    )
}

fn is_rfc1918_or_loopback_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_loopback()
}

fn is_private_or_loopback_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_rfc1918_or_loopback_v4(v4);
    }
    false
}

/// Returns `true` strictly for loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`),
/// RFC 1918 private LAN addresses (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`),
/// IPv4-mapped IPv6 equivalents (`[::ffff:192.168.x.x]`, etc.), and `.local` mDNS hosts.
/// Public IPv4/IPv6 addresses and public domains ALWAYS return `false`.
fn is_private_or_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
    {
        return true;
    }
    if let Ok(v4) = normalized.parse::<Ipv4Addr>() {
        return is_rfc1918_or_loopback_v4(v4);
    }
    let unbracketed = normalized
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&normalized);
    if let Ok(v6) = unbracketed.parse::<Ipv6Addr>() {
        return is_private_or_loopback_v6(v6);
    }
    false
}

/// Validates and normalizes a Pane server URL to a strict canonical origin (`scheme://host[:port]`).
///
/// Security guarantees:
/// - Strips invisible Unicode format characters (BOM / zero-width copy-paste artifacts from mobile).
/// - Rejects control characters, whitespace, semicolons, commas, quotes, or wildcards (prevents CSP injection).
/// - Rejects embedded userinfo (`user:pass@host`).
/// - In release (`allow_http_cleartext == false`), strictly requires `https://` and rejects ALL `http://`.
/// - In debug/test builds (`allow_http_cleartext == true`), permits `http://` strictly for RFC 1918 private LAN
///   IPs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`localhost`, `127.0.0.0/8`, `::1`),
///   and `.local` hosts — rejecting all public cleartext HTTP addresses.
/// - Preserves Cloudflare Quick Tunnel subdomains, custom domains, and custom ports (e.g. `:8443`).
pub fn normalize_configured_server_origin(
    raw: &str,
    allow_http_cleartext: bool,
) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !is_invisible_format_char(*c))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return Err("Server URL cannot be empty".into());
    }
    if trimmed.chars().any(|c| {
        c.is_control() || c.is_whitespace() || matches!(c, ';' | ',' | '\'' | '"' | '*' | '\\')
    }) {
        return Err("Server URL contains forbidden characters".into());
    }

    let parsed = Url::parse(trimmed)
        .map_err(|_| "Server URL must include https:// (for example, https://pane.example.com)".to_string())?;

    match parsed.scheme() {
        "https" => {}
        "http" if allow_http_cleartext => {}
        "http" => {
            return Err("Release builds strictly require an HTTPS server URL.".into());
        }
        _ => {
            return Err("Server URL must use https://".into());
        }
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Server URL must not contain embedded credentials".into());
    }

    let raw_host = parsed
        .host_str()
        .filter(|h| !h.is_empty() && !h.contains('*'))
        .ok_or_else(|| "Server URL is missing a valid host".to_string())?;

    if parsed.scheme() == "http" && !is_private_or_loopback_host(raw_host) {
        let safe_host: String = raw_host
            .chars()
            .filter(|c| c.is_ascii_graphic())
            .take(64)
            .collect();
        return Err(format!(
            "HTTP is only permitted for local or private LAN test servers (rejected host: {safe_host}; use https:// for remote servers)."
        ));
    }

    // Strip accidental trailing dot from IPv4/localhost hosts (e.g. Android keyboard auto-period `192.168.3.2.`)
    let canonical_host = {
        let stripped = raw_host.trim_end_matches('.');
        if !stripped.is_empty()
            && (stripped.eq_ignore_ascii_case("localhost")
                || stripped.parse::<Ipv4Addr>().is_ok())
        {
            stripped
        } else {
            raw_host
        }
    };

    let scheme = parsed.scheme();
    let origin = match parsed.port() {
        Some(port) => format!("{scheme}://{canonical_host}:{port}"),
        None => format!("{scheme}://{canonical_host}"),
    };

    // Final defense-in-depth check against any CSP delimiter leaking into the formatted origin
    if origin.chars().any(|c| c.is_control() || c.is_whitespace() || c == ';') {
        return Err("Normalized server origin failed safety validation".into());
    }

    Ok(origin)
}

/// Derives the matching WebSocket origin (`wss://host[:port]` or `ws://host[:port]`)
/// from an already validated HTTP(S) origin.
pub fn derive_ws_origin(http_origin: &str) -> Option<String> {
    if let Some(rest) = http_origin.strip_prefix("https://") {
        Some(format!("wss://{rest}"))
    } else if let Some(rest) = http_origin.strip_prefix("http://") {
        Some(format!("ws://{rest}"))
    } else {
        None
    }
}

/// Resolves the effective runtime origin from `configured_server_url` (or build-time default),
/// returning `None` if neither is configured or if the value is invalid for the current build mode.
pub fn resolve_effective_server_origin(
    configured_server_url: Option<&str>,
    build_default: Option<&str>,
    allow_http_cleartext: bool,
) -> Option<String> {
    let candidate = configured_server_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| build_default.map(str::trim).filter(|s| !s.is_empty()))?;
    normalize_configured_server_origin(candidate, allow_http_cleartext).ok()
}

/// Applies the configured Pane server's exact HTTPS + WSS origins to a production CSP string.
///
/// - Never adds bare `https:`, `wss:`, `http:`, `ws:`, or `*` wildcards.
/// - Strips any accidental bare `https:` / `wss:` / `*` tokens from `connect-src` in release mode.
/// - Preserves all other directives verbatim (including Tauri-injected script/style hashes).
pub fn apply_configured_server_to_csp(
    base_csp: &str,
    configured_server_url: Option<&str>,
    allow_http_cleartext: bool,
) -> String {
    let fallback_default = build_default_server_url().or_else(|| {
        if allow_http_cleartext {
            default_debug_server_url()
        } else {
            None
        }
    });
    let resolved = resolve_effective_server_origin(
        configured_server_url,
        fallback_default,
        allow_http_cleartext,
    );
    apply_resolved_origin_to_csp(base_csp, resolved.as_deref(), allow_http_cleartext)
}

pub fn apply_resolved_origin_to_csp(
    base_csp: &str,
    resolved_origin: Option<&str>,
    allow_http_cleartext: bool,
) -> String {
    let mut directives: Vec<(String, Vec<String>)> = Vec::new();
    let mut connect_idx: Option<usize> = None;

    for raw_part in base_csp.split(';') {
        let trimmed = raw_part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut tokens = trimmed.split_whitespace();
        let Some(name) = tokens.next() else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        let mut sources: Vec<String> = tokens.map(str::to_string).collect();
        if lower == "connect-src" {
            if !allow_http_cleartext {
                sources.retain(|src| {
                    !matches!(src.as_str(), "https:" | "wss:" | "http:" | "ws:" | "*")
                });
            }
            connect_idx = Some(directives.len());
        }
        directives.push((name.to_string(), sources));
    }

    let target_idx = match connect_idx {
        Some(idx) => idx,
        None => {
            directives.push((
                "connect-src".to_string(),
                vec![
                    "'self'".to_string(),
                    "ipc:".to_string(),
                    "http://ipc.localhost".to_string(),
                    "https://ipc.localhost".to_string(),
                ],
            ));
            directives.len() - 1
        }
    };

    if let Some(origin) = resolved_origin
        .and_then(|o| normalize_configured_server_origin(o, allow_http_cleartext).ok())
    {
        let sources = &mut directives[target_idx].1;
        if !sources.iter().any(|s| s == &origin) {
            sources.push(origin.clone());
        }
        if let Some(ws_origin) = derive_ws_origin(&origin) {
            if !sources.iter().any(|s| s == &ws_origin) {
                sources.push(ws_origin);
            }
        }
    }

    directives
        .into_iter()
        .map(|(name, sources)| {
            if sources.is_empty() {
                name
            } else {
                format!("{name} {}", sources.join(" "))
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE_RELEASE_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

    #[test]
    fn allows_cloudflare_tunnel_custom_domain_and_custom_port_in_release_csp() {
        let cf_csp = apply_resolved_origin_to_csp(
            BASE_RELEASE_CSP,
            Some("https://advice-filters-tapes-wildlife.trycloudflare.com/some/path?x=1"),
            false,
        );
        assert!(cf_csp.contains("connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost https://advice-filters-tapes-wildlife.trycloudflare.com wss://advice-filters-tapes-wildlife.trycloudflare.com;"));
        assert!(!cf_csp.contains(" https: "));
        assert!(!cf_csp.contains(" wss: "));
        assert!(!cf_csp.contains("/some/path"));

        let custom_domain_csp = apply_resolved_origin_to_csp(
            BASE_RELEASE_CSP,
            Some("https://pane.example.com:8443/"),
            false,
        );
        assert!(custom_domain_csp.contains("https://pane.example.com:8443 wss://pane.example.com:8443"));
        assert!(!custom_domain_csp.contains("trycloudflare.com"));
    }

    #[test]
    fn keeps_connect_src_closed_when_no_server_configured_or_cleartext_http_in_release() {
        let empty_csp = apply_resolved_origin_to_csp(BASE_RELEASE_CSP, None, false);
        assert!(empty_csp.contains("connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost;"));
        assert!(!empty_csp.contains("wss://"));
        assert!(!empty_csp.contains(" https: "));
        assert!(!empty_csp.contains(" wss: "));
        // Only the Tauri IPC localhost origin may use https:// when no server is configured
        assert_eq!(empty_csp.matches("https://").count(), 1);
        assert!(empty_csp.contains("https://ipc.localhost"));

        // Cleartext HTTP must be rejected in release mode
        assert!(normalize_configured_server_origin("http://192.168.3.2:4000", false).is_err());
        let http_csp = apply_resolved_origin_to_csp(
            BASE_RELEASE_CSP,
            Some("http://192.168.3.2:4000"),
            false,
        );
        assert!(!http_csp.contains("192.168.3.2"));
        assert!(!http_csp.contains("ws://"));

        // Debug builds allow ONLY the single configured HTTP/WS LAN origin without scheme wildcards
        let debug_http_csp = apply_resolved_origin_to_csp(
            BASE_RELEASE_CSP,
            Some("http://192.168.3.2:4100/"),
            true,
        );
        assert!(debug_http_csp.contains("connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost http://192.168.3.2:4100 ws://192.168.3.2:4100;"));
        assert!(!debug_http_csp.contains(" http: "));
        assert!(!debug_http_csp.contains(" ws: "));
    }

    #[test]
    fn blocks_csp_injection_credentials_and_wildcards_in_server_url() {
        assert!(normalize_configured_server_origin(
            "https://pane.example.com; script-src 'unsafe-inline'",
            false
        )
        .is_err());
        assert!(normalize_configured_server_origin("https://user:pass@pane.example.com", false).is_err());
        assert!(normalize_configured_server_origin("https://*.trycloudflare.com", false).is_err());
        assert!(normalize_configured_server_origin("javascript:alert(1)", false).is_err());
        assert!(normalize_configured_server_origin("https://pane.example.com\r\nX-Inject: 1", false).is_err());

        // Also strips any accidental bare scheme wildcards from an incoming base policy in release
        let leaky_base = "default-src 'self'; connect-src 'self' ipc: https: wss: *; object-src 'none'";
        let sanitized = apply_resolved_origin_to_csp(
            leaky_base,
            Some("https://pane.example.com"),
            false,
        );
        assert_eq!(
            sanitized,
            "default-src 'self'; connect-src 'self' ipc: https://pane.example.com wss://pane.example.com; object-src 'none'"
        );
    }

    #[test]
    fn enforces_debug_private_lan_http_and_desktop_debug_default_while_blocking_public_http() {
        // Loopback & full RFC 1918 private LAN HTTP ranges are permitted in debug/test builds
        assert_eq!(
            normalize_configured_server_origin("http://localhost:4100", true).unwrap(),
            "http://localhost:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://localhost.:4100", true).unwrap(),
            "http://localhost:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://dev.localhost:4100", true).unwrap(),
            "http://dev.localhost:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://127.0.0.1:4100", true).unwrap(),
            "http://127.0.0.1:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://127.0.0.2:4100", true).unwrap(),
            "http://127.0.0.2:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://[::1]:4100", true).unwrap(),
            "http://[::1]:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://192.168.3.2:4100/", true).unwrap(),
            "http://192.168.3.2:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://192.168.0.1:4100", true).unwrap(),
            "http://192.168.0.1:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://192.168.255.254:4100", true).unwrap(),
            "http://192.168.255.254:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://10.0.0.5:4100", true).unwrap(),
            "http://10.0.0.5:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://10.0.2.2:4100", true).unwrap(),
            "http://10.0.2.2:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://172.16.0.1:4100", true).unwrap(),
            "http://172.16.0.1:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://172.31.255.254:4100", true).unwrap(),
            "http://172.31.255.254:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://[::ffff:192.168.3.2]:4100", true).unwrap(),
            "http://[::ffff:c0a8:302]:4100"
        );
        // Mobile copy-paste artifacts (zero-width space / BOM) & trailing keyboard dot normalize cleanly
        assert_eq!(
            normalize_configured_server_origin("\u{FEFF}http://192.168.3.2\u{200B}:4100", true)
                .unwrap(),
            "http://192.168.3.2:4100"
        );
        assert_eq!(
            normalize_configured_server_origin("http://192.168.3.2.:4100", true).unwrap(),
            "http://192.168.3.2:4100"
        );

        // Arbitrary public HTTP hosts MUST still be rejected even in debug/test builds
        for public_http in [
            "http://example.com:4100",
            "http://pane.example.com",
            "http://8.8.8.8:4100",
            "http://1.1.1.1:4100",
            "http://11.0.0.1:4100",
            "http://172.15.255.254:4100",
            "http://172.32.0.1:4100",
            "http://192.167.3.2:4100",
            "http://192.169.3.2:4100",
            "http://[::ffff:8.8.8.8]:4100",
            "http://192.168.3.2.evil.com:4100",
            "http://localhost.evil.com:4100",
        ] {
            assert!(
                normalize_configured_server_origin(public_http, true).is_err(),
                "Expected public HTTP URL to be rejected: {public_http}"
            );
        }

        // Release mode strictly rejects ALL cleartext HTTP, including 127.0.0.1, localhost, and 192.168.3.2
        assert!(normalize_configured_server_origin("http://localhost:4100", false).is_err());
        assert!(normalize_configured_server_origin("http://127.0.0.1:4100", false).is_err());
        assert!(normalize_configured_server_origin("http://192.168.3.2:4100", false).is_err());
        assert!(normalize_configured_server_origin("http://10.0.0.5:4100", false).is_err());
        assert!(normalize_configured_server_origin("http://172.16.0.1:4100", false).is_err());

        #[cfg(all(debug_assertions, not(any(target_os = "android", target_os = "ios"))))]
        {
            assert_eq!(default_debug_server_url(), Some("http://127.0.0.1:4100"));
            let default_debug_csp = apply_configured_server_to_csp(BASE_RELEASE_CSP, None, true);
            assert!(default_debug_csp.contains("http://127.0.0.1:4100 ws://127.0.0.1:4100"));
        }
    }
}
