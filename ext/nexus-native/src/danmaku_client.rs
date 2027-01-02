use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::blocking::run_on_thread;
use crate::db::StateStore;
use crate::secret::SecretStore;

const DANDANPLAY_ORIGIN: &str = "https://api.dandanplay.net";
const KEY_APP_ID: &str = "dandanplay:app_id";
const KEY_APP_SECRET: &str = "dandanplay:app_secret";
const API_HOSTS_SETTING_NS: &str = "danmaku.api_hosts";
const MAX_API_HOSTS: usize = 10;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT_SECS: u64 = 10;
const GLOBAL_TIMEOUT_SECS: u64 = 15;
const TOTAL_FALLBACK_BUDGET_SECS: u64 = 25;
const MAX_RESPONSE_BYTES: u64 = 32 * 1024 * 1024;

const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CredentialSource {
    User,
    Builtin,
    None,
}

impl CredentialSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Builtin => "builtin",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedCredentials {
    source: CredentialSource,
    app_id: String,
    app_secret: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialStatusResponse {
    configured: bool,
    source: &'static str,
    app_id_preview: Option<String>,
    uses_fallback: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetCredentialsResponse {
    ok: bool,
    uses_fallback: bool,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetApiHostsResponse {
    ok: bool,
    hosts: Vec<String>,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientEnvelope {
    ok: bool,
    status: u16,
    kind: &'static str,
    body: Option<String>,
    error_code: Option<String>,
    message: Option<String>,
}

impl ClientEnvelope {
    fn ok(status: u16, body: String) -> Self {
        Self {
            ok: true,
            status,
            kind: "ok",
            body: Some(body),
            error_code: None,
            message: None,
        }
    }

    fn err(
        status: u16,
        kind: &'static str,
        error_code: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            status,
            kind,
            body: None,
            error_code,
            message: Some(message.into()),
        }
    }

    fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"ok":false,"status":0,"kind":"invalid_response","body":null,"errorCode":null,"message":"Failed to serialize response"}"#
                .to_owned()
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RedirectDecision {
    next_url: String,
    next_path: String,
    strip_auth_headers: bool,
    switch_to_get: bool,
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn resolve_credentials_from(
    user_app_id: Option<&str>,
    user_app_secret: Option<&str>,
    builtin_app_id: Option<&str>,
    builtin_app_secret: Option<&str>,
) -> Option<ResolvedCredentials> {
    if let (Some(app_id), Some(app_secret)) = (
        non_empty_trimmed(user_app_id),
        non_empty_trimmed(user_app_secret),
    ) {
        return Some(ResolvedCredentials {
            source: CredentialSource::User,
            app_id,
            app_secret,
        });
    }
    if let (Some(app_id), Some(app_secret)) = (
        non_empty_trimmed(builtin_app_id),
        non_empty_trimmed(builtin_app_secret),
    ) {
        return Some(ResolvedCredentials {
            source: CredentialSource::Builtin,
            app_id,
            app_secret,
        });
    }
    None
}

fn resolve_active_credentials() -> Option<ResolvedCredentials> {
    let user_id = SecretStore::get_secret(KEY_APP_ID.to_owned());
    let user_secret = SecretStore::get_secret(KEY_APP_SECRET.to_owned());
    resolve_credentials_from(
        Some(user_id.as_str()),
        Some(user_secret.as_str()),
        option_env!("NEXUS_DANDANPLAY_APP_ID"),
        option_env!("NEXUS_DANDANPLAY_APP_SECRET"),
    )
}

fn format_app_id_preview(app_id: &str) -> String {
    let chars: Vec<char> = app_id.chars().collect();
    if chars.len() <= 4 {
        "****".to_owned()
    } else if chars.len() <= 8 {
        let prefix: String = chars[..2].iter().collect();
        format!("{prefix}****")
    } else {
        let prefix: String = chars[..4].iter().collect();
        let suffix: String = chars[chars.len() - 2..].iter().collect();
        format!("{prefix}…{suffix}")
    }
}

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn compute_signature(
    app_id: &str,
    timestamp_sec: i64,
    path_without_query: &str,
    app_secret: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(app_id.as_bytes());
    hasher.update(timestamp_sec.to_string().as_bytes());
    hasher.update(path_without_query.as_bytes());
    hasher.update(app_secret.as_bytes());
    let digest = hasher.finalize();
    base64_encode(&digest)
}

fn percent_encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn is_auth_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("x-appid")
        || name.eq_ignore_ascii_case("x-timestamp")
        || name.eq_ignore_ascii_case("x-signature")
        || name.eq_ignore_ascii_case("authorization")
}

fn resolve_redirect_url(base: &str, location: &str) -> Option<String> {
    let loc = location.trim();
    if loc.is_empty() {
        return None;
    }
    if loc.contains("://") {
        return Some(loc.to_owned());
    }
    let base_uri: ureq::http::Uri = base.parse().ok()?;
    let scheme = base_uri.scheme_str()?;
    let authority = base_uri.authority()?.as_str();
    if loc.starts_with("//") {
        return Some(format!("{scheme}:{loc}"));
    }
    if loc.starts_with('/') {
        return Some(format!("{scheme}://{authority}{loc}"));
    }
    let base_path = base_uri.path();
    let dir = match base_path.rfind('/') {
        Some(idx) => &base_path[..=idx],
        None => "/",
    };
    Some(format!("{scheme}://{authority}{dir}{loc}"))
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == "localhost" || lower == "127.0.0.1" || lower == "[::1]" || lower == "::1"
}

fn is_official_dandanplay_base(base: &str) -> bool {
    // Only the normalized official base may receive signed requests.
    base == DANDANPLAY_ORIGIN
}

fn normalize_api_base(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("API host cannot be empty");
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        return Err("API host must not contain query parameters or fragments");
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let uri = with_scheme
        .parse::<ureq::http::Uri>()
        .map_err(|_| "Invalid API host URL")?;
    let scheme = uri
        .scheme_str()
        .ok_or("Invalid API host scheme")?
        .to_ascii_lowercase();
    let authority = uri.authority().ok_or("Missing API host")?;
    if authority.as_str().contains('@') {
        return Err("API host must not contain embedded credentials");
    }
    let host = uri.host().ok_or("Missing API host")?.to_ascii_lowercase();
    let valid_host = if let Some(ip) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        ip.parse::<std::net::Ipv6Addr>().is_ok()
    } else {
        host.len() <= 253
            && host.split('.').all(|label| {
                (1..=63).contains(&label.len())
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
    };
    if !valid_host
        || (authority.as_str().len() != host.len() && !matches!(uri.port_u16(), Some(1..)))
    {
        return Err("Invalid API host or port");
    }
    if scheme != "https" && !(scheme == "http" && is_loopback_host(&host)) {
        return Err("Only HTTPS hosts (or http://localhost for local development) are allowed");
    }
    let port_part = match uri.port_u16() {
        Some(443) if scheme == "https" => String::new(),
        Some(80) if scheme == "http" => String::new(),
        Some(p) => format!(":{p}"),
        None => String::new(),
    };
    let path = uri.path().trim_end_matches('/');
    Ok(format!("{scheme}://{host}{port_part}{path}"))
}

fn normalize_api_hosts(raw_hosts: &[String]) -> Result<Vec<String>, &'static str> {
    if raw_hosts.len() > MAX_API_HOSTS {
        return Err("Too many API hosts configured");
    }
    let mut out: Vec<String> = Vec::new();
    for raw in raw_hosts {
        let normalized = normalize_api_base(raw)?;
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Ok(out)
}

fn resolve_active_api_hosts() -> Vec<String> {
    let raw = StateStore::get_setting("global".to_owned(), API_HOSTS_SETTING_NS.to_owned());
    if !raw.trim().is_empty()
        && let Ok(parsed) = serde_json::from_str::<Vec<String>>(&raw)
        && let Ok(valid) = normalize_api_hosts(&parsed)
        && !valid.is_empty()
    {
        return valid;
    }
    vec![DANDANPLAY_ORIGIN.to_owned()]
}

fn evaluate_redirect(
    origin_base: &str,
    current_url: &str,
    location: &str,
    status: u16,
    current_method: &str,
    hop: usize,
) -> Result<RedirectDecision, &'static str> {
    if hop >= MAX_REDIRECTS {
        return Err("Exceeded maximum redirect hops");
    }
    let Some(next_url) = resolve_redirect_url(current_url, location) else {
        return Err("Invalid redirect target");
    };
    let Ok(next_uri) = next_url.parse::<ureq::http::Uri>() else {
        return Err("Invalid redirect target");
    };
    let Some(scheme) = next_uri.scheme_str() else {
        return Err("Disallowed redirect target");
    };
    let Some(host) = next_uri.host() else {
        return Err("Invalid redirect host");
    };
    let origin = origin_base
        .parse::<ureq::http::Uri>()
        .map_err(|_| "Invalid origin")?;
    let default_port = if scheme.eq_ignore_ascii_case("http") {
        80
    } else {
        443
    };
    let is_same_origin = origin.scheme() == next_uri.scheme()
        && origin
            .host()
            .is_some_and(|original| original.eq_ignore_ascii_case(host))
        && origin.port_u16().unwrap_or(default_port) == next_uri.port_u16().unwrap_or(default_port);
    if !scheme.eq_ignore_ascii_case("https")
        && !(is_same_origin && scheme.eq_ignore_ascii_case("http") && is_loopback_host(host))
    {
        return Err("Disallowed non-HTTPS redirect target");
    }
    if next_uri
        .authority()
        .is_some_and(|a| a.as_str().contains('@'))
    {
        return Err("Invalid redirect authority");
    }
    let switch_to_get = status == 303
        || (matches!(status, 301 | 302) && !current_method.eq_ignore_ascii_case("GET"));
    let next_path = next_uri.path().to_owned();

    Ok(RedirectDecision {
        next_url,
        next_path,
        strip_auth_headers: !is_same_origin,
        switch_to_get,
    })
}

fn apply_redirect_headers(
    headers: &mut Vec<(String, String)>,
    decision: &RedirectDecision,
    creds: Option<&ResolvedCredentials>,
    signed_path: &mut String,
    timestamp_sec: i64,
) {
    if decision.strip_auth_headers {
        headers.retain(|(k, _)| !is_auth_header(k));
    } else if let Some(c) = creds
        && decision.next_path != *signed_path
    {
        // Re-sign when a same-origin redirect changes the request path so DanDanPlay accepts it.
        let signature =
            compute_signature(&c.app_id, timestamp_sec, &decision.next_path, &c.app_secret);
        headers.retain(|(k, _)| !is_auth_header(k));
        headers.push(("X-AppId".to_owned(), c.app_id.clone()));
        headers.push(("X-Timestamp".to_owned(), timestamp_sec.to_string()));
        headers.push(("X-Signature".to_owned(), signature));
        *signed_path = decision.next_path.clone();
    }
    if decision.switch_to_get {
        headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type"));
    }
}

fn shared_http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let config = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(CONNECT_TIMEOUT_SECS)))
            .timeout_global(Some(Duration::from_secs(GLOBAL_TIMEOUT_SECS)))
            .max_redirects(0)
            .http_status_as_error(false)
            .build();
        ureq::Agent::new_with_config(config)
    })
}

fn looks_like_json_payload(body: &str) -> bool {
    matches!(body.trim_start().as_bytes().first(), Some(b'{' | b'['))
}

fn current_unix_timestamp_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn record_danmaku_log(
    level: &str,
    code: &str,
    message: &str,
    http: Option<u16>,
    ms: Option<u64>,
    context: serde_json::Value,
) {
    let mut event = json!({
        "module": "danmaku",
        "level": level,
        "code": code,
        "message": message,
        "context": context,
    });
    if let Some(status) = http
        && (100..=599).contains(&status)
    {
        event["http"] = json!(status);
    }
    if let Some(elapsed) = ms {
        event["ms"] = json!(elapsed);
    }
    let _ = nexus_diagnostics::record_json(&event.to_string());
}

struct HostTarget<'a> {
    origin_base: &'a str,
    host_index: usize,
    host_count: usize,
}

fn execute_signed_request_on_base(
    host: HostTarget<'_>,
    endpoint: &'static str,
    path_without_query: &str,
    query: Option<&str>,
    mut post_body: Option<&str>,
    request_timeout: Duration,
) -> ClientEnvelope {
    let HostTarget {
        origin_base,
        host_index,
        host_count,
    } = host;
    let started = Instant::now();
    let is_official = is_official_dandanplay_base(origin_base);
    let creds = is_official.then(resolve_active_credentials).flatten();
    if is_official && creds.is_none() {
        record_danmaku_log(
            "warn",
            "danmaku.auth_unconfigured",
            "DanDanPlay credentials are not configured",
            None,
            None,
            json!({
                "endpoint": endpoint,
                "credentialSource": "none",
                "hostIndex": host_index,
                "hostCount": host_count,
            }),
        );
        return ClientEnvelope::err(
            0,
            "unconfigured",
            None,
            "DanDanPlay credentials are not configured",
        );
    }

    let (cred_source, app_id_preview) = match &creds {
        Some(c) => (c.source.as_str(), Some(format_app_id_preview(&c.app_id))),
        None => ("none_custom_host", None),
    };

    let mut current_url = match query {
        Some(q) if !q.is_empty() => format!("{origin_base}{path_without_query}?{q}"),
        _ => format!("{origin_base}{path_without_query}"),
    };
    let mut signed_path = path_without_query.to_owned();
    let mut headers = vec![("Accept".to_owned(), "application/json".to_owned())];
    if let Some(c) = &creds {
        let timestamp = current_unix_timestamp_secs();
        let signature = compute_signature(&c.app_id, timestamp, &signed_path, &c.app_secret);
        headers.push(("X-AppId".to_owned(), c.app_id.clone()));
        headers.push(("X-Timestamp".to_owned(), timestamp.to_string()));
        headers.push(("X-Signature".to_owned(), signature));
    }
    if post_body.is_some() {
        headers.push(("Content-Type".to_owned(), "application/json".to_owned()));
    }

    let agent = shared_http_agent();

    for hop in 0..=MAX_REDIRECTS {
        let Some(remaining) = request_timeout.checked_sub(started.elapsed()) else {
            let elapsed = started.elapsed().as_millis() as u64;
            return ClientEnvelope::err(
                0,
                "timeout",
                None,
                format!("DanDanPlay request timed out after {elapsed}ms"),
            );
        };
        let hop_timeout = remaining.min(Duration::from_secs(GLOBAL_TIMEOUT_SECS));
        let result = if let Some(body) = post_body {
            let mut req = agent
                .post(&current_url)
                .config()
                .timeout_global(Some(hop_timeout))
                .build();
            for (k, v) in &headers {
                req = req.header(k, v);
            }
            req.send(body)
        } else {
            let mut req = agent
                .get(&current_url)
                .config()
                .timeout_global(Some(hop_timeout))
                .build();
            for (k, v) in &headers {
                req = req.header(k, v);
            }
            req.call()
        };

        let resp = match result {
            Ok(r) => r,
            Err(ureq::Error::Timeout(_)) => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_danmaku_log(
                    "warn",
                    "danmaku.request_failed",
                    "DanDanPlay request timed out",
                    None,
                    Some(elapsed),
                    json!({
                        "endpoint": endpoint,
                        "kind": "timeout",
                        "credentialSource": cred_source,
                        "hostIndex": host_index,
                        "hostCount": host_count,
                        "redirects": hop,
                    }),
                );
                return ClientEnvelope::err(0, "timeout", None, "DanDanPlay request timed out");
            }
            Err(_) => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_danmaku_log(
                    "warn",
                    "danmaku.request_failed",
                    "DanDanPlay network request failed",
                    None,
                    Some(elapsed),
                    json!({
                        "endpoint": endpoint,
                        "kind": "network",
                        "credentialSource": cred_source,
                        "hostIndex": host_index,
                        "hostCount": host_count,
                        "redirects": hop,
                    }),
                );
                return ClientEnvelope::err(
                    0,
                    "network",
                    None,
                    "DanDanPlay network request failed",
                );
            }
        };

        let status = resp.status().as_u16();
        let elapsed = started.elapsed().as_millis() as u64;
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = resp.headers().get("location").and_then(|v| v.to_str().ok())
            else {
                record_danmaku_log(
                    "warn",
                    "danmaku.redirect_rejected",
                    "DanDanPlay redirect missing Location header",
                    Some(status),
                    Some(elapsed),
                    json!({ "endpoint": endpoint, "hostIndex": host_index, "redirects": hop }),
                );
                return ClientEnvelope::err(
                    status,
                    "network",
                    None,
                    "Redirect missing Location header",
                );
            };
            let decision = match evaluate_redirect(
                origin_base,
                &current_url,
                location,
                status,
                if post_body.is_some() { "POST" } else { "GET" },
                hop,
            ) {
                Ok(d) => d,
                Err(reason) => {
                    record_danmaku_log(
                        "warn",
                        "danmaku.redirect_rejected",
                        reason,
                        Some(status),
                        Some(elapsed),
                        json!({ "endpoint": endpoint, "hostIndex": host_index, "redirects": hop }),
                    );
                    return ClientEnvelope::err(status, "network", None, reason);
                }
            };
            apply_redirect_headers(
                &mut headers,
                &decision,
                creds.as_ref(),
                &mut signed_path,
                current_unix_timestamp_secs(),
            );
            if decision.switch_to_get {
                post_body = None;
            }
            current_url = decision.next_url;
            continue;
        }

        if status == 401 || status == 403 {
            record_danmaku_log(
                "error",
                "danmaku.auth_failed",
                "DanDanPlay authentication failed",
                Some(status),
                Some(elapsed),
                json!({
                    "endpoint": endpoint,
                    "credentialSource": cred_source,
                    "appIdPreview": app_id_preview,
                    "hostIndex": host_index,
                    "hostCount": host_count,
                    "redirects": hop,
                }),
            );
            return ClientEnvelope::err(
                status,
                "auth_failed",
                Some(status.to_string()),
                "DanDanPlay authentication failed",
            );
        }
        if status == 429 {
            record_danmaku_log(
                "warn",
                "danmaku.rate_limited",
                "DanDanPlay rate limit exceeded",
                Some(status),
                Some(elapsed),
                json!({
                    "endpoint": endpoint,
                    "credentialSource": cred_source,
                    "hostIndex": host_index,
                    "hostCount": host_count,
                    "redirects": hop,
                }),
            );
            return ClientEnvelope::err(
                status,
                "rate_limited",
                Some(status.to_string()),
                "DanDanPlay rate limit exceeded",
            );
        }
        if !(200..300).contains(&status) {
            record_danmaku_log(
                "warn",
                "danmaku.request_failed",
                "DanDanPlay returned non-2xx HTTP status",
                Some(status),
                Some(elapsed),
                json!({
                    "endpoint": endpoint,
                    "kind": "http_error",
                    "credentialSource": cred_source,
                    "hostIndex": host_index,
                    "hostCount": host_count,
                    "redirects": hop,
                }),
            );
            return ClientEnvelope::err(
                status,
                "http_error",
                Some(status.to_string()),
                format!("DanDanPlay returned HTTP {status}"),
            );
        }

        return match resp
            .into_body()
            .with_config()
            .limit(MAX_RESPONSE_BYTES)
            .read_to_string()
        {
            Ok(text) => {
                if !looks_like_json_payload(&text) {
                    record_danmaku_log(
                        "warn",
                        "danmaku.request_failed",
                        "DanDanPlay endpoint returned non-JSON 2xx payload",
                        Some(status),
                        Some(elapsed),
                        json!({
                            "endpoint": endpoint,
                            "kind": "invalid_response",
                            "credentialSource": cred_source,
                            "hostIndex": host_index,
                            "hostCount": host_count,
                            "redirects": hop,
                        }),
                    );
                    return ClientEnvelope::err(
                        status,
                        "invalid_response",
                        None,
                        "DanDanPlay endpoint returned non-JSON response",
                    );
                }
                record_danmaku_log(
                    "debug",
                    "danmaku.request_ok",
                    "DanDanPlay request completed",
                    Some(status),
                    Some(elapsed),
                    json!({
                        "endpoint": endpoint,
                        "credentialSource": cred_source,
                        "hostIndex": host_index,
                        "hostCount": host_count,
                        "redirects": hop,
                    }),
                );
                ClientEnvelope::ok(status, text)
            }
            Err(_) => {
                record_danmaku_log(
                    "warn",
                    "danmaku.request_failed",
                    "Failed to read DanDanPlay response body",
                    Some(status),
                    Some(elapsed),
                    json!({
                        "endpoint": endpoint,
                        "kind": "invalid_response",
                        "credentialSource": cred_source,
                        "hostIndex": host_index,
                        "hostCount": host_count,
                        "redirects": hop,
                    }),
                );
                ClientEnvelope::err(
                    status,
                    "invalid_response",
                    None,
                    "Failed to read DanDanPlay response body",
                )
            }
        };
    }

    let elapsed = started.elapsed().as_millis() as u64;
    record_danmaku_log(
        "warn",
        "danmaku.redirect_rejected",
        "Exceeded maximum redirect hops",
        None,
        Some(elapsed),
        json!({ "endpoint": endpoint, "hostIndex": host_index, "redirects": MAX_REDIRECTS }),
    );
    ClientEnvelope::err(0, "network", None, "Exceeded maximum redirect hops")
}

fn should_try_next_host(env: &ClientEnvelope) -> bool {
    if env.ok {
        return false;
    }
    matches!(
        env.kind,
        "network" | "timeout" | "unconfigured" | "rate_limited" | "invalid_response"
    ) || (env.kind == "http_error" && (env.status >= 500 || env.status == 404))
}

fn execute_signed_request(
    endpoint: &'static str,
    path_without_query: &str,
    query: Option<&str>,
    post_body: Option<String>,
) -> ClientEnvelope {
    let hosts = resolve_active_api_hosts();
    let host_count = hosts.len();
    let deadline = Instant::now() + Duration::from_secs(TOTAL_FALLBACK_BUDGET_SECS);
    for (idx, base) in hosts.iter().enumerate() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining < Duration::from_secs(1) {
            return ClientEnvelope::err(0, "timeout", None, "DanDanPlay host fallback timed out");
        }
        let host_timeout = remaining.min(Duration::from_secs(GLOBAL_TIMEOUT_SECS));
        let env = execute_signed_request_on_base(
            HostTarget {
                origin_base: base,
                host_index: idx,
                host_count,
            },
            endpoint,
            path_without_query,
            query,
            post_body.as_deref(),
            host_timeout,
        );
        if env.ok || idx + 1 >= host_count || !should_try_next_host(&env) {
            return env;
        }
        if deadline.saturating_duration_since(Instant::now()) < Duration::from_secs(1) {
            return env;
        }
        record_danmaku_log(
            "warn",
            "danmaku.host_fallback",
            "Falling back to next DanDanPlay API host",
            if env.status > 0 {
                Some(env.status)
            } else {
                None
            },
            None,
            json!({
                "endpoint": endpoint,
                "fromHostIndex": idx,
                "nextHostIndex": idx + 1,
                "hostCount": host_count,
                "kind": env.kind,
            }),
        );
    }
    ClientEnvelope::err(0, "unconfigured", None, "No API hosts configured")
}

/// Restricted native DanDanPlay v2 API client with dual-track credentials and request signing.
#[module]
pub struct DanmakuClient;

#[module]
impl DanmakuClient {
    /// Returns credential configuration status without exposing the AppSecret.
    pub fn credential_status() -> String {
        let resolved = resolve_active_credentials();
        let response = match resolved {
            Some(creds) => {
                let uses_fallback = creds.source == CredentialSource::User
                    && (SecretStore::uses_fallback(KEY_APP_ID.to_owned())
                        || SecretStore::uses_fallback(KEY_APP_SECRET.to_owned()));
                CredentialStatusResponse {
                    configured: true,
                    source: creds.source.as_str(),
                    app_id_preview: Some(format_app_id_preview(&creds.app_id)),
                    uses_fallback,
                }
            }
            None => CredentialStatusResponse {
                configured: false,
                source: CredentialSource::None.as_str(),
                app_id_preview: None,
                uses_fallback: false,
            },
        };
        serde_json::to_string(&response).unwrap_or_else(|_| {
            r#"{"configured":false,"source":"none","appIdPreview":null,"usesFallback":false}"#
                .to_owned()
        })
    }

    /// Saves user-provided DanDanPlay AppId and AppSecret in OS credential storage.
    pub fn set_credentials(app_id: String, app_secret: String) -> String {
        let trimmed_id = app_id.trim();
        let trimmed_secret = app_secret.trim();
        if trimmed_id.is_empty() || trimmed_secret.is_empty() {
            record_danmaku_log(
                "warn",
                "danmaku.credentials_save_failed",
                "Rejected empty DanDanPlay credentials",
                None,
                None,
                json!({ "reason": "empty_input" }),
            );
            return serde_json::to_string(&SetCredentialsResponse {
                ok: false,
                uses_fallback: false,
                error: Some("AppId and AppSecret are required".to_owned()),
            })
            .unwrap_or_default();
        }

        if !SecretStore::set_secret(KEY_APP_ID.to_owned(), trimmed_id.to_owned()) {
            record_danmaku_log(
                "error",
                "danmaku.credentials_save_failed",
                "Failed to store DanDanPlay AppId in OS keyring",
                None,
                None,
                json!({ "reason": "keyring_write_failed" }),
            );
            return serde_json::to_string(&SetCredentialsResponse {
                ok: false,
                uses_fallback: false,
                error: Some("Failed to store credentials in OS keyring".to_owned()),
            })
            .unwrap_or_default();
        }

        if !SecretStore::set_secret(KEY_APP_SECRET.to_owned(), trimmed_secret.to_owned()) {
            let _ = SecretStore::delete_secret(KEY_APP_ID.to_owned());
            record_danmaku_log(
                "error",
                "danmaku.credentials_save_failed",
                "Failed to store DanDanPlay AppSecret in OS keyring",
                None,
                None,
                json!({ "reason": "keyring_write_failed" }),
            );
            return serde_json::to_string(&SetCredentialsResponse {
                ok: false,
                uses_fallback: false,
                error: Some("Failed to store credentials in OS keyring".to_owned()),
            })
            .unwrap_or_default();
        }

        let uses_fallback = SecretStore::uses_fallback(KEY_APP_ID.to_owned())
            || SecretStore::uses_fallback(KEY_APP_SECRET.to_owned());
        record_danmaku_log(
            if uses_fallback { "warn" } else { "info" },
            "danmaku.credentials_saved",
            if uses_fallback {
                "Saved DanDanPlay credentials using local fallback file"
            } else {
                "Saved DanDanPlay credentials in OS keyring"
            },
            None,
            None,
            json!({
                "appIdPreview": format_app_id_preview(trimmed_id),
                "usesFallback": uses_fallback,
            }),
        );
        serde_json::to_string(&SetCredentialsResponse {
            ok: true,
            uses_fallback,
            error: None,
        })
        .unwrap_or_default()
    }

    /// Clears user-provided DanDanPlay credentials from OS credential storage.
    pub fn clear_credentials() -> bool {
        let ok_id = SecretStore::delete_secret(KEY_APP_ID.to_owned());
        let ok_secret = SecretStore::delete_secret(KEY_APP_SECRET.to_owned());
        let ok = ok_id && ok_secret;
        record_danmaku_log(
            if ok { "info" } else { "warn" },
            if ok {
                "danmaku.credentials_cleared"
            } else {
                "danmaku.credentials_clear_failed"
            },
            if ok {
                "Cleared custom DanDanPlay credentials"
            } else {
                "Failed to clear custom DanDanPlay credentials"
            },
            None,
            None,
            json!({}),
        );
        ok
    }

    /// Returns the ordered list of configured DanDanPlay-compatible API base URLs (JSON array).
    pub fn get_api_hosts() -> String {
        serde_json::to_string(&resolve_active_api_hosts())
            .unwrap_or_else(|_| format!(r#"["{DANDANPLAY_ORIGIN}"]"#))
    }

    /// Validates and persists the ordered list of DanDanPlay-compatible API base URLs.
    /// Passing an empty array resets to the default official API host.
    pub fn set_api_hosts(hosts_json: String) -> String {
        let parsed = match serde_json::from_str::<Vec<String>>(&hosts_json) {
            Ok(list) => list,
            Err(_) => {
                return serde_json::to_string(&SetApiHostsResponse {
                    ok: false,
                    hosts: resolve_active_api_hosts(),
                    error: Some("Invalid API hosts list".to_owned()),
                })
                .unwrap_or_default();
            }
        };

        let normalized = match normalize_api_hosts(&parsed) {
            Ok(list) => list,
            Err(reason) => {
                record_danmaku_log(
                    "warn",
                    "danmaku.api_hosts_rejected",
                    reason,
                    None,
                    None,
                    json!({ "count": parsed.len() }),
                );
                return serde_json::to_string(&SetApiHostsResponse {
                    ok: false,
                    hosts: resolve_active_api_hosts(),
                    error: Some(reason.to_owned()),
                })
                .unwrap_or_default();
            }
        };

        let saved = if normalized.is_empty() {
            StateStore::delete_setting("global".to_owned(), API_HOSTS_SETTING_NS.to_owned())
        } else {
            let encoded = serde_json::to_string(&normalized).unwrap_or_default();
            StateStore::set_setting(
                "global".to_owned(),
                API_HOSTS_SETTING_NS.to_owned(),
                encoded,
            )
        };

        let effective = resolve_active_api_hosts();
        let has_custom = effective.iter().any(|h| !is_official_dandanplay_base(h));
        record_danmaku_log(
            if saved { "info" } else { "warn" },
            if saved {
                "danmaku.api_hosts_updated"
            } else {
                "danmaku.api_hosts_save_failed"
            },
            if saved {
                "Updated DanDanPlay-compatible API host list"
            } else {
                "Failed to persist DanDanPlay-compatible API host list"
            },
            None,
            None,
            json!({ "count": effective.len(), "hasCustomHost": has_custom }),
        );

        serde_json::to_string(&SetApiHostsResponse {
            ok: saved,
            hosts: effective,
            error: if saved {
                None
            } else {
                Some("Failed to save API hosts".to_owned())
            },
        })
        .unwrap_or_default()
    }

    /// Sends a POST `/api/v2/match` request.
    pub async fn match_episode(payload_json: String) -> String {
        run_on_thread(move || {
            if serde_json::from_str::<serde_json::Value>(&payload_json).is_err() {
                return ClientEnvelope::err(
                    0,
                    "invalid_response",
                    None,
                    "Invalid match request payload",
                )
                .to_json();
            }
            execute_signed_request("match", "/api/v2/match", None, Some(payload_json)).to_json()
        })
        .await
    }

    /// Sends a GET `/api/v2/search/episodes` request.
    pub async fn search_episodes(anime: String, episode: String) -> String {
        run_on_thread(move || {
            let trimmed_anime = anime.trim();
            if trimmed_anime.is_empty() {
                return ClientEnvelope::err(
                    0,
                    "invalid_response",
                    None,
                    "Search query cannot be empty",
                )
                .to_json();
            }
            let mut query = format!("anime={}", percent_encode_query_component(trimmed_anime));
            let trimmed_episode = episode.trim();
            if !trimmed_episode.is_empty() {
                query.push_str("&episode=");
                query.push_str(&percent_encode_query_component(trimmed_episode));
            }
            execute_signed_request("search", "/api/v2/search/episodes", Some(&query), None)
                .to_json()
        })
        .await
    }

    /// Sends a GET `/api/v2/comment/{episode_id}` request.
    pub async fn fetch_comments(episode_id: i64, with_related: bool, ch_convert: i32) -> String {
        run_on_thread(move || {
            if episode_id <= 0 {
                return ClientEnvelope::err(0, "invalid_response", None, "Invalid episodeId")
                    .to_json();
            }
            let path = format!("/api/v2/comment/{episode_id}");
            let normalized_convert = match ch_convert {
                1 | 3 => ch_convert,
                _ => 0,
            };
            let query = format!(
                "withRelated={}&chConvert={normalized_convert}",
                if with_related { "true" } else { "false" }
            );
            execute_signed_request("comments", &path, Some(&query), None).to_json()
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encode_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn signature_matches_deterministic_dandanplay_vector_and_is_case_sensitive() {
        // Input: "testapp1700000000/api/v2/search/episodestestsecret"
        // SHA-256 hex: 21aa575cfc709f4eed16a8ab3e2ced166f0f4ab0cd43715b4f6aaaa31ef5665d
        // Base64: IapXXPxwn07tFqirPiztFm8PSrDNQ3FbT2qqox71Zl0=
        let sig = compute_signature(
            "testapp",
            1700000000,
            "/api/v2/search/episodes",
            "testsecret",
        );
        assert_eq!(sig, "IapXXPxwn07tFqirPiztFm8PSrDNQ3FbT2qqox71Zl0=");

        // Path is case-sensitive and must exclude query parameters.
        let different_case = compute_signature(
            "testapp",
            1700000000,
            "/api/v2/search/Episodes",
            "testsecret",
        );
        assert_ne!(sig, different_case);

        let with_query = compute_signature(
            "testapp",
            1700000000,
            "/api/v2/search/episodes?anime=frieren",
            "testsecret",
        );
        assert_ne!(sig, with_query);
    }

    #[test]
    fn dual_track_credential_precedence_prefers_user_then_builtin_then_none() {
        // User overrides builtin when both are present.
        let both = resolve_credentials_from(
            Some(" user_id "),
            Some(" user_secret "),
            Some("builtin_id"),
            Some("builtin_secret"),
        )
        .expect("expected user credentials");
        assert_eq!(both.source, CredentialSource::User);
        assert_eq!(both.app_id, "user_id");
        assert_eq!(both.app_secret, "user_secret");

        // Falls back to builtin when user credentials are empty or incomplete.
        let builtin = resolve_credentials_from(
            Some("user_only_id"),
            Some("   "),
            Some("builtin_id"),
            Some("builtin_secret"),
        )
        .expect("expected builtin credentials");
        assert_eq!(builtin.source, CredentialSource::Builtin);
        assert_eq!(builtin.app_id, "builtin_id");
        assert_eq!(builtin.app_secret, "builtin_secret");

        // Returns None when neither track is complete.
        assert_eq!(
            resolve_credentials_from(None, None, Some(""), Some("builtin_secret")),
            None
        );
        assert_eq!(resolve_credentials_from(None, None, None, None), None);
    }

    #[test]
    fn redirect_policy_enforces_https_auth_stripping_and_hop_limit() {
        let origin = "https://api.dandanplay.net";
        let base = "https://api.dandanplay.net/api/v2/comment/10001?withRelated=true";

        // Rejects non-HTTPS redirect.
        assert!(
            evaluate_redirect(
                origin,
                base,
                "http://cdn.example.com/10001.json",
                302,
                "GET",
                0
            )
            .is_err()
        );

        // Strips auth headers on cross-host HTTPS redirect.
        let cross = evaluate_redirect(
            origin,
            base,
            "https://cdn.example.net/comments/10001.json",
            302,
            "GET",
            0,
        )
        .expect("cross-host https redirect should be allowed");
        assert!(cross.strip_auth_headers);
        assert_eq!(
            cross.next_url,
            "https://cdn.example.net/comments/10001.json"
        );

        let mut headers = vec![
            ("X-AppId".to_owned(), "id".to_owned()),
            ("X-Timestamp".to_owned(), "1700000000".to_owned()),
            ("X-Signature".to_owned(), "sig".to_owned()),
            ("Authorization".to_owned(), "Bearer tok".to_owned()),
            ("Accept".to_owned(), "application/json".to_owned()),
        ];
        let mut signed_path = "/api/v2/comment/10001".to_owned();
        let test_creds = ResolvedCredentials {
            source: CredentialSource::User,
            app_id: "id".to_owned(),
            app_secret: "secret".to_owned(),
        };
        apply_redirect_headers(
            &mut headers,
            &cross,
            Some(&test_creds),
            &mut signed_path,
            1700000005,
        );
        assert_eq!(
            headers,
            vec![("Accept".to_owned(), "application/json".to_owned())]
        );

        // Keeps auth headers on same-host HTTPS redirect with identical path.
        let same = evaluate_redirect(
            origin,
            base,
            "/api/v2/comment/10001?withRelated=true&v=2",
            302,
            "GET",
            0,
        )
        .expect("same-host https redirect should be allowed");
        assert!(!same.strip_auth_headers);
        assert_eq!(
            same.next_url,
            "https://api.dandanplay.net/api/v2/comment/10001?withRelated=true&v=2"
        );
        let mut same_headers = vec![
            ("X-AppId".to_owned(), "id".to_owned()),
            ("X-Timestamp".to_owned(), "1700000000".to_owned()),
            ("X-Signature".to_owned(), "sig".to_owned()),
            ("Accept".to_owned(), "application/json".to_owned()),
        ];
        let mut same_signed_path = "/api/v2/comment/10001".to_owned();
        apply_redirect_headers(
            &mut same_headers,
            &same,
            Some(&test_creds),
            &mut same_signed_path,
            1700000005,
        );
        assert_eq!(same_headers.len(), 4);
        assert!(
            same_headers
                .iter()
                .any(|(k, v)| k == "X-Signature" && v == "sig")
        );

        // Re-signs auth headers when same-origin redirect changes the URL path.
        let same_new_path = evaluate_redirect(
            origin,
            base,
            "/api/v2/comment/10001/v2?withRelated=true",
            302,
            "GET",
            0,
        )
        .expect("same-host path change redirect should be allowed");
        apply_redirect_headers(
            &mut same_headers,
            &same_new_path,
            Some(&test_creds),
            &mut same_signed_path,
            1700000010,
        );
        let expected_sig =
            compute_signature("id", 1700000010, "/api/v2/comment/10001/v2", "secret");
        assert_eq!(same_signed_path, "/api/v2/comment/10001/v2");
        assert!(
            same_headers
                .iter()
                .any(|(k, v)| k == "X-Signature" && v == &expected_sig)
        );

        // Custom compatible origin keeps auth on same custom host and strips on cross-host.
        let custom_origin = "https://danmu.example.com/proxy";
        let custom_req = "https://danmu.example.com/proxy/api/v2/comment/42";
        let custom_same = evaluate_redirect(
            custom_origin,
            custom_req,
            "/proxy/api/v2/comment/42?v=2",
            302,
            "GET",
            0,
        )
        .expect("same custom host redirect should be allowed");
        assert!(!custom_same.strip_auth_headers);
        let custom_cross = evaluate_redirect(
            custom_origin,
            custom_req,
            "https://other.cdn.net/42.json",
            302,
            "GET",
            0,
        )
        .expect("cross-host redirect from custom host should be allowed");
        assert!(custom_cross.strip_auth_headers);

        // Enforces max hops (5 redirects allowed: hops 0..4; hop 5 fails).
        assert!(
            evaluate_redirect(origin, base, "https://cdn.example.net/c", 302, "GET", 4).is_ok()
        );
        assert!(
            evaluate_redirect(origin, base, "https://cdn.example.net/c", 302, "GET", 5).is_err()
        );
    }

    #[test]
    fn normalize_api_hosts_validates_deduplicates_and_supports_custom_origins() {
        let hosts = normalize_api_hosts(&[
            "danmu.example.com/".to_owned(),
            "HTTPS://DANMU.EXAMPLE.COM".to_owned(),
            "https://mirror.example.org/dandan/".to_owned(),
            "http://localhost:8080/".to_owned(),
        ])
        .expect("valid host list should normalize");
        assert_eq!(
            hosts,
            vec![
                "https://danmu.example.com",
                "https://mirror.example.org/dandan",
                "http://localhost:8080",
            ]
        );

        assert!(normalize_api_base("http://evil.example.com").is_err());
        assert!(normalize_api_base("https://user:pass@danmu.example.com").is_err());
        assert!(normalize_api_base("https://danmu.example.com?token=1").is_err());
        assert!(normalize_api_base("   ").is_err());
        assert!(normalize_api_base("example.org:65536").is_err());
        assert!(normalize_api_base("example.org:abc").is_err());
        assert!(normalize_api_base("example..org").is_err());
        assert!(normalize_api_base("http://[::1]:8080").is_ok());
        assert!(normalize_api_hosts(&vec!["example.org".to_owned(); MAX_API_HOSTS + 1]).is_err());
        assert!(is_official_dandanplay_base(
            &normalize_api_base("API.DANDANPLAY.NET:443/").unwrap()
        ));
        assert!(!is_official_dandanplay_base(
            "https://api.dandanplay.net:8443"
        ));
        assert!(!is_official_dandanplay_base("https://mirror.example.org"));
    }

    #[test]
    fn fallback_only_retries_unavailable_hosts() {
        for (status, kind) in [
            (0, "unconfigured"),
            (0, "timeout"),
            (0, "network"),
            (429, "rate_limited"),
            (200, "invalid_response"),
            (503, "http_error"),
            (404, "http_error"),
        ] {
            assert!(should_try_next_host(&ClientEnvelope::err(
                status, kind, None, "test"
            )));
        }
        for (status, kind) in [(401, "auth_failed"), (400, "http_error")] {
            assert!(!should_try_next_host(&ClientEnvelope::err(
                status, kind, None, "test"
            )));
        }
        assert!(!should_try_next_host(&ClientEnvelope::ok(
            200,
            String::new()
        )));
        assert!(looks_like_json_payload("  {\"ok\":true}"));
        assert!(looks_like_json_payload("\n[]"));
        assert!(!looks_like_json_payload("<html>502 Bad Gateway</html>"));
    }

    #[test]
    fn percent_encode_handles_unicode_and_reserved_chars() {
        assert_eq!(
            percent_encode_query_component("葬送的芙莉莲 S1&E01"),
            "%E8%91%AC%E9%80%81%E7%9A%84%E8%8A%99%E8%8E%89%E8%8E%B2%20S1%26E01"
        );
    }
}
