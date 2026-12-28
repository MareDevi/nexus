use serde_json::Value;

const REDACTED: &str = "<redacted>";

const SENSITIVE_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "x-emby-token",
    "x-mediabrowser-token",
    "x-emby-authorization",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "secret",
    "client_secret",
    "password",
    "passwd",
    "pwd",
    "authorization",
    "cookie",
    "set-cookie",
    "credential",
    "credentials",
];

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if SENSITIVE_KEYS.iter().any(|k| *k == lower) {
        return true;
    }
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("cookie")
        || lower.contains("authorization")
}

fn redact_url_query_params(segment: &str) -> String {
    let Some(q_pos) = segment.find('?') else {
        return segment.to_string();
    };
    let (base, query_and_frag) = segment.split_at(q_pos);
    let query_part = &query_and_frag[1..];
    let (query, frag) = match query_part.find('#') {
        Some(f) => (&query_part[..f], &query_part[f..]),
        None => (query_part, ""),
    };
    let mut out = String::with_capacity(segment.len());
    out.push_str(base);
    out.push('?');
    for (idx, pair) in query.split('&').enumerate() {
        if idx > 0 {
            out.push('&');
        }
        if let Some(eq) = pair.find('=') {
            let k = &pair[..eq];
            if is_sensitive_key(k) {
                out.push_str(k);
                out.push('=');
                out.push_str(REDACTED);
            } else {
                out.push_str(pair);
            }
        } else {
            out.push_str(pair);
        }
    }
    out.push_str(frag);
    out
}

fn redact_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find("://") {
        let after_scheme = idx + 3;
        let url_end = rest[after_scheme..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ']' | '>' | ','))
            .map_or(rest.len(), |offset| after_scheme + offset);
        // Walk back to include the scheme if it's ascii letters
        let scheme_start = rest[..idx]
            .rfind(|c: char| !c.is_ascii_alphanumeric() && c != '+' && c != '-' && c != '.')
            .map_or(0, |p| p + 1);
        out.push_str(&rest[..scheme_start]);
        let segment = &rest[scheme_start..url_end];
        out.push_str(&redact_url_query_params(segment));
        rest = &rest[url_end..];
    }
    out.push_str(rest);
    out
}

fn redact_headers_and_tokens(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    for (line_idx, line) in text.split('\n').enumerate() {
        if line_idx > 0 {
            result.push('\n');
        }
        result.push_str(&redact_line_secrets(line));
    }
    result
}

fn redact_line_secrets(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    // Full header line redaction: Authorization:, Cookie:, X-Emby-Token:, etc.
    for header in [
        "authorization:",
        "x-emby-authorization:",
        "x-emby-token:",
        "x-mediabrowser-token:",
        "cookie:",
        "set-cookie:",
    ] {
        if let Some(pos) = lower.find(header) {
            let prefix_end = pos + header.len();
            let mut out = String::with_capacity(line.len());
            out.push_str(&line[..prefix_end]);
            out.push(' ');
            out.push_str(REDACTED);
            return out;
        }
    }

    // Inline `Bearer <token>` redaction
    let mut working = line.to_string();
    loop {
        let low = working.to_ascii_lowercase();
        let Some(pos) = low.find("bearer ") else {
            break;
        };
        let val_start = pos + "bearer ".len();
        if working[val_start..].starts_with(REDACTED) {
            break;
        }
        let val_end = working[val_start..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | ')' | ']'))
            .map_or(working.len(), |off| val_start + off);
        if val_end == val_start {
            break;
        }
        working.replace_range(val_start..val_end, REDACTED);
    }

    // Inline key=value / key="value" redaction for sensitive keys
    for key in [
        "api_key=",
        "apikey=",
        "access_token=",
        "refresh_token=",
        "client_secret=",
        "token=",
        "password=",
        "secret=",
    ] {
        let mut search_from = 0;
        while search_from < working.len() {
            let low = working.to_ascii_lowercase();
            let Some(rel) = low[search_from..].find(key) else {
                break;
            };
            let pos = search_from + rel;
            // Ensure word boundary before key (avoid matching e.g. `not_a_token=` only if alphanumeric)
            let boundary_ok = pos == 0
                || !working.as_bytes()[pos - 1].is_ascii_alphanumeric();
            let val_start = pos + key.len();
            if !boundary_ok {
                search_from = val_start;
                continue;
            }
            if working[val_start..].starts_with(REDACTED)
                || working[val_start..].starts_with(&format!("\"{REDACTED}\""))
            {
                search_from = val_start + REDACTED.len();
                continue;
            }
            let quoted = working[val_start..].starts_with('"')
                || working[val_start..].starts_with('\'');
            let (replace_start, val_end) = if quoted {
                let quote = working.as_bytes()[val_start] as char;
                let inner_start = val_start + 1;
                let end = working[inner_start..]
                    .find(quote)
                    .map_or(working.len(), |off| inner_start + off);
                (inner_start, end)
            } else {
                let end = working[val_start..]
                    .find(|c: char| {
                        c.is_whitespace() || matches!(c, '&' | ',' | ';' | ')' | ']' | '"' | '\'')
                    })
                    .map_or(working.len(), |off| val_start + off);
                (val_start, end)
            };
            if val_end > replace_start {
                working.replace_range(replace_start..val_end, REDACTED);
                search_from = replace_start + REDACTED.len();
            } else {
                search_from = val_start;
            }
        }
    }

    working
}

pub fn redact_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let step1 = redact_urls(input);
    redact_headers_and_tokens(&step1)
}

pub fn redact_json(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if is_sensitive_key(k) {
                    *v = Value::String(REDACTED.into());
                } else {
                    redact_json(v);
                }
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_json(item);
            }
        }
        Value::String(s) => {
            *s = redact_text(s);
        }
        _ => {}
    }
}

pub fn truncate_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes.saturating_sub(3);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = s[..end].to_string();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_sensitive_url_params_while_keeping_path_and_safe_params() {
        let input = "GET https://emby.local:8096/Videos/42/stream?Static=true&api_key=supersecret&MediaSourceId=abc&X-Emby-Token=tok123 failed (403)";
        let got = redact_text(input);
        assert!(got.contains("https://emby.local:8096/Videos/42/stream?"));
        assert!(got.contains("Static=true"));
        assert!(got.contains("MediaSourceId=abc"));
        assert!(got.contains("api_key=<redacted>"));
        assert!(got.contains("X-Emby-Token=<redacted>"));
        assert!(!got.contains("supersecret"));
        assert!(!got.contains("tok123"));
    }

    #[test]
    fn redacts_bearer_headers_and_inline_tokens() {
        assert_eq!(
            redact_text("Authorization: Bearer eyJhbGciOi.payload.sig"),
            "Authorization: <redacted>"
        );
        assert_eq!(
            redact_text("failed with Bearer my_secret_jwt_123 on /me"),
            "failed with Bearer <redacted> on /me"
        );
        assert_eq!(
            redact_text("Emby Client=\"Nexus\", Token=\"abc-999\""),
            "Emby Client=\"Nexus\", Token=\"<redacted>\""
        );
        assert_eq!(
            redact_text("Cookie: session_id=xyz; theme=dark"),
            "Cookie: <redacted>"
        );
    }

    #[test]
    fn redacts_nested_json_keys_and_string_values() {
        let mut payload = json!({
            "method": "POST",
            "path": "/Users/AuthenticateByName",
            "accessToken": "secret_access",
            "nested": {
                "client_secret": "shhh",
                "url": "https://api.bgm.tv/v0/me?access_token=abc&limit=10"
            }
        });
        redact_json(&mut payload);
        assert_eq!(payload["method"], "POST");
        assert_eq!(payload["accessToken"], "<redacted>");
        assert_eq!(payload["nested"]["client_secret"], "<redacted>");
        assert_eq!(
            payload["nested"]["url"],
            "https://api.bgm.tv/v0/me?access_token=<redacted>&limit=10"
        );
    }

    #[test]
    fn preserves_normal_error_messages_and_file_locations() {
        let msg = "[vo/gpu-next] error: Anime4K_Restore_CNN_M.glsl:42: undeclared identifier 'HOOKED_tex'";
        assert_eq!(redact_text(msg), msg);
    }
}
