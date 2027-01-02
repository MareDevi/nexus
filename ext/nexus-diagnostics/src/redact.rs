use serde_json::Value;

const REDACTED: &str = "<redacted>";

const SENSITIVE_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "x-emby-token",
    "x-mediabrowser-token",
    "x-emby-authorization",
    "x-appid",
    "x-signature",
    "appid",
    "app_id",
    "app_secret",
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
    "sig",
    "sign",
    "signature",
    "x-amz-signature",
    "x-amz-credential",
    "x-amz-security-token",
    "x-goog-signature",
    "x-goog-credential",
    "auth",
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
        || lower.contains("signature")
        || lower.contains("credential")
}

fn is_sensitive_query_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    lower == "code" || is_sensitive_key(&lower)
}

fn redact_url_userinfo(segment: &str) -> String {
    let Some(scheme_end) = segment.find("://") else {
        return segment.to_string();
    };
    let authority_start = scheme_end + 3;
    let authority_end = segment[authority_start..]
        .find(['/', '?', '#'])
        .map_or(segment.len(), |off| authority_start + off);
    let authority = &segment[authority_start..authority_end];
    if let Some(at_pos) = authority.rfind('@') {
        let mut out = String::with_capacity(segment.len());
        out.push_str(&segment[..authority_start]);
        out.push_str(REDACTED);
        out.push('@');
        out.push_str(&authority[at_pos + 1..]);
        out.push_str(&segment[authority_end..]);
        return out;
    }
    segment.to_string()
}

fn redact_url_query_params(segment: &str) -> String {
    let with_safe_userinfo = redact_url_userinfo(segment);
    let Some(q_pos) = with_safe_userinfo.find('?') else {
        return with_safe_userinfo;
    };
    let (base, query_and_frag) = with_safe_userinfo.split_at(q_pos);
    let query_part = &query_and_frag[1..];
    let (query, frag) = match query_part.find('#') {
        Some(f) => (&query_part[..f], &query_part[f..]),
        None => (query_part, ""),
    };
    let mut out = String::with_capacity(with_safe_userinfo.len());
    out.push_str(base);
    out.push('?');
    for (idx, pair) in query.split('&').enumerate() {
        if idx > 0 {
            out.push('&');
        }
        if let Some(eq) = pair.find('=') {
            let k = &pair[..eq];
            if is_sensitive_query_key(k) {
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
            .find(|c: char| {
                !c.is_ascii()
                    || c.is_whitespace()
                    || matches!(c, '"' | '\'' | ')' | ']' | '>' | ',')
            })
            .map_or(rest.len(), |offset| after_scheme + offset);
        // UTF-8 safe walk back to the start of the ASCII scheme
        let scheme_start = rest[..idx]
            .char_indices()
            .rev()
            .find(|&(_, c)| !c.is_ascii_alphanumeric() && c != '+' && c != '-' && c != '.')
            .map_or(0, |(p, c)| p + c.len_utf8());
        out.push_str(&rest[..scheme_start]);
        let segment = &rest[scheme_start..url_end];
        out.push_str(&redact_url_query_params(segment));
        rest = &rest[url_end..];
    }
    out.push_str(rest);
    out
}

fn redact_json_string_secrets(line: &str) -> String {
    let mut working = line.to_string();
    let mut cursor = 0;
    while cursor < working.len() {
        let Some(open_rel) = working[cursor..].find('"') else {
            break;
        };
        let key_open = cursor + open_rel;
        let key_start = key_open + 1;
        let Some(close_rel) = working[key_start..].find('"') else {
            break;
        };
        let key_end = key_start + close_rel;
        let key = &working[key_start..key_end];
        let after_key = key_end + 1;
        if is_sensitive_key(key) {
            let trimmed_ws =
                working[after_key..].trim_start_matches(|c: char| c.is_ascii_whitespace());
            let ws_len = working[after_key..].len() - trimmed_ws.len();
            let colon_pos = after_key + ws_len;
            if working[colon_pos..].starts_with(':') {
                let after_colon = colon_pos + 1;
                let trimmed_val =
                    working[after_colon..].trim_start_matches(|c: char| c.is_ascii_whitespace());
                let val_ws_len = working[after_colon..].len() - trimmed_val.len();
                let val_open = after_colon + val_ws_len;
                if working[val_open..].starts_with('"') {
                    let inner_start = val_open + 1;
                    // Find unescaped closing quote
                    let mut inner_end = inner_start;
                    let bytes = working.as_bytes();
                    while inner_end < bytes.len() {
                        if bytes[inner_end] == b'\\' && inner_end + 1 < bytes.len() {
                            inner_end += 2;
                            continue;
                        }
                        if bytes[inner_end] == b'"' {
                            break;
                        }
                        inner_end += 1;
                    }
                    if inner_end < bytes.len() && &working[inner_start..inner_end] != REDACTED {
                        working.replace_range(inner_start..inner_end, REDACTED);
                        cursor = inner_start + REDACTED.len() + 1;
                        continue;
                    }
                    cursor = inner_end.saturating_add(1).min(working.len());
                    continue;
                }
            }
        }
        cursor = after_key;
    }
    working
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
    let mut working = redact_json_string_secrets(line);
    let lower = working.to_ascii_lowercase();

    // Full header line redaction (only when not inside a JSON key quote)
    for header in [
        "authorization:",
        "x-emby-authorization:",
        "x-emby-token:",
        "x-appid:",
        "x-signature:",
        "x-mediabrowser-token:",
        "cookie:",
        "set-cookie:",
    ] {
        if let Some(pos) = lower.find(header) {
            let quoted = pos > 0 && working.as_bytes()[pos - 1] == b'"';
            if !quoted {
                let prefix_end = pos + header.len();
                let mut out = String::with_capacity(working.len());
                out.push_str(&working[..prefix_end]);
                out.push(' ');
                out.push_str(REDACTED);
                return out;
            }
        }
    }

    // Inline `Bearer <token>` redaction (handles multiple occurrences on one line)
    let mut bearer_cursor = 0;
    while bearer_cursor < working.len() {
        let low = working.to_ascii_lowercase();
        let Some(rel) = low[bearer_cursor..].find("bearer ") else {
            break;
        };
        let pos = bearer_cursor + rel;
        let val_start = pos + "bearer ".len();
        if working[val_start..].starts_with(REDACTED) {
            bearer_cursor = val_start + REDACTED.len();
            continue;
        }
        let val_end = working[val_start..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | ')' | ']'))
            .map_or(working.len(), |off| val_start + off);
        if val_end == val_start {
            bearer_cursor = val_start;
            continue;
        }
        working.replace_range(val_start..val_end, REDACTED);
        bearer_cursor = val_start + REDACTED.len();
    }

    // Inline key=value / key="value" redaction for sensitive keys (including relative URLs)
    for key in [
        "x-amz-security-token=",
        "x-amz-signature=",
        "x-amz-credential=",
        "x-goog-signature=",
        "x-goog-credential=",
        "api_key=",
        "apikey=",
        "access_token=",
        "refresh_token=",
        "client_secret=",
        "token=",
        "password=",
        "passwd=",
        "pwd=",
        "secret=",
        "credentials=",
        "credential=",
        "signature=",
        "sign=",
        "sig=",
        "auth=",
        "code=",
    ] {
        let mut search_from = 0;
        while search_from < working.len() {
            let low = working.to_ascii_lowercase();
            let Some(rel) = low[search_from..].find(key) else {
                break;
            };
            let pos = search_from + rel;
            let boundary_ok = pos == 0 || !working.as_bytes()[pos - 1].is_ascii_alphanumeric();
            let val_start = pos + key.len();
            if !boundary_ok {
                search_from = val_start;
                continue;
            }
            // Only redact `code=` when preceded by `?` or `&` (URL query parameter) so `code=http.error` stays readable
            if key == "code=" && (pos == 0 || !matches!(working.as_bytes()[pos - 1], b'?' | b'&')) {
                search_from = val_start;
                continue;
            }
            if working[val_start..].starts_with(REDACTED)
                || working[val_start..].starts_with(&format!("\"{REDACTED}\""))
            {
                search_from = val_start + REDACTED.len();
                continue;
            }
            let quoted =
                working[val_start..].starts_with('"') || working[val_start..].starts_with('\'');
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
    fn handles_multibyte_utf8_immediately_before_urls_without_panicking() {
        let input = "地址：https://emby.local/stream?api_key=secret123（失败）加载失败http://user:pass@nas.local/a?code=oauth999";
        let got = redact_text(input);
        assert!(got.contains("地址：https://emby.local/stream?api_key=<redacted>"));
        assert!(got.contains("http://<redacted>@nas.local/a?code=<redacted>"));
        assert!(!got.contains("secret123"));
        assert!(!got.contains("pass"));
        assert!(!got.contains("oauth999"));
    }

    #[test]
    fn redacts_sensitive_url_params_while_keeping_path_and_safe_params() {
        let input = "GET https://emby.local:8096/Videos/42/stream?Static=true&api_key=supersecret&MediaSourceId=abc&X-Emby-Token=tok123&code=authcode failed (403)";
        let got = redact_text(input);
        assert!(got.contains("https://emby.local:8096/Videos/42/stream?"));
        assert!(got.contains("Static=true"));
        assert!(got.contains("MediaSourceId=abc"));
        assert!(got.contains("api_key=<redacted>"));
        assert!(got.contains("X-Emby-Token=<redacted>"));
        assert!(got.contains("code=<redacted>"));
        assert!(!got.contains("supersecret"));
        assert!(!got.contains("tok123"));
        assert!(!got.contains("authcode"));
    }

    #[test]
    fn redacts_bearer_headers_multiple_bearers_and_json_strings() {
        assert_eq!(
            redact_text("Authorization: Bearer eyJhbGciOi.payload.sig"),
            "Authorization: <redacted>"
        );
        assert_eq!(
            redact_text("first Bearer tok1 and second Bearer tok2"),
            "first Bearer <redacted> and second Bearer <redacted>"
        );
        assert_eq!(
            redact_text("Emby Client=\"Nexus\", Token=\"abc-999\""),
            "Emby Client=\"Nexus\", Token=\"<redacted>\""
        );
        let json_body = r#"{"access_token":"real_tok","client_secret":"shhh","error":"bad_grant"}"#;
        let redacted_body = redact_text(json_body);
        assert!(redacted_body.contains(r#""access_token":"<redacted>""#));
        assert!(redacted_body.contains(r#""client_secret":"<redacted>""#));
        assert!(redacted_body.contains(r#""error":"bad_grant""#));
        assert!(!redacted_body.contains("real_tok"));
        assert!(!redacted_body.contains("shhh"));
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

    #[test]
    fn redacts_signed_url_query_params_for_s3_oss_gcs_and_media_servers() {
        let s3 = "GET https://cdn.example.com/media/movie.mkv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7/20260101/us-east-1/s3/aws4_request&X-Amz-Security-Token=IQoJb3JpZ2luX2Vj&X-Amz-Signature=deadbeef123456&partNumber=1";
        let got_s3 = redact_text(s3);
        assert!(got_s3.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(got_s3.contains("partNumber=1"));
        assert!(got_s3.contains("X-Amz-Credential=<redacted>"));
        assert!(got_s3.contains("X-Amz-Security-Token=<redacted>"));
        assert!(got_s3.contains("X-Amz-Signature=<redacted>"));
        assert!(!got_s3.contains("AKIAIOSFODNN7"));
        assert!(!got_s3.contains("IQoJb3JpZ2luX2Vj"));
        assert!(!got_s3.contains("deadbeef123456"));

        let gcs_and_oss = "https://storage.googleapis.com/bucket/ep1.mkv?X-Goog-Credential=svc%40proj.iam&X-Goog-Signature=googsig999&Expires=1700000000 and https://oss.example.cn/ep2.mkv?sign=osssign777&sig=short888&Signature=ossFullSig&auth=rawauth555";
        let got_multi = redact_text(gcs_and_oss);
        assert!(got_multi.contains("Expires=1700000000"));
        assert!(got_multi.contains("X-Goog-Credential=<redacted>"));
        assert!(got_multi.contains("X-Goog-Signature=<redacted>"));
        assert!(got_multi.contains("sign=<redacted>"));
        assert!(got_multi.contains("sig=<redacted>"));
        assert!(got_multi.contains("Signature=<redacted>"));
        assert!(got_multi.contains("auth=<redacted>"));
        assert!(!got_multi.contains("googsig999"));
        assert!(!got_multi.contains("osssign777"));
        assert!(!got_multi.contains("short888"));
        assert!(!got_multi.contains("ossFullSig"));
        assert!(!got_multi.contains("rawauth555"));

        let relative =
            "/Videos/99/stream?Static=true&sig=relsig&x-amz-signature=relamz&auth=relauth";
        let got_rel = redact_text(relative);
        assert!(got_rel.contains("Static=true"));
        assert!(got_rel.contains("sig=<redacted>"));
        assert!(got_rel.contains("x-amz-signature=<redacted>"));
        assert!(got_rel.contains("auth=<redacted>"));
        assert!(!got_rel.contains("relsig"));
        assert!(!got_rel.contains("relamz"));
        assert!(!got_rel.contains("relauth"));
    }

    #[test]
    fn redacts_raw_authorization_and_cookie_headers_without_breaking_other_lines() {
        let headers = [
            "HTTP/1.1 403 Forbidden",
            "Authorization: MediaBrowser Token=\"emby-secret-1\"",
            "X-Emby-Authorization: MediaBrowser Client=\"Nexus\", Token=\"emby-secret-2\"",
            "X-Emby-Token: raw-emby-tok",
            "Cookie: session_id=cookie-secret; theme=dark",
            "Set-Cookie: sid=setcookie-secret; HttpOnly",
            "X-Request-Id: req-42",
        ]
        .join("\n");

        let got = redact_text(&headers);
        assert!(got.contains("HTTP/1.1 403 Forbidden"));
        assert!(got.contains("X-Request-Id: req-42"));
        assert!(got.contains("Authorization: <redacted>"));
        assert!(got.contains("X-Emby-Authorization: <redacted>"));
        assert!(got.contains("X-Emby-Token: <redacted>"));
        assert!(got.contains("Cookie: <redacted>"));
        assert!(got.contains("Set-Cookie: <redacted>"));
        assert!(!got.contains("emby-secret-1"));
        assert!(!got.contains("emby-secret-2"));
        assert!(!got.contains("raw-emby-tok"));
        assert!(!got.contains("cookie-secret"));
        assert!(!got.contains("setcookie-secret"));
    }

    #[test]
    fn redacts_dandanplay_auth_headers_and_json_fields() {
        let headers = [
            "X-AppId: my-secret-appid-1234",
            "X-Signature: IapXXPxwn07tFqirPiztFm8PSrDNQ3FbT2qqox71Zl0=",
            "X-Timestamp: 1700000000",
        ]
        .join("\n");
        let got = redact_text(&headers);
        assert!(got.contains("X-AppId: <redacted>"));
        assert!(got.contains("X-Signature: <redacted>"));
        assert!(got.contains("X-Timestamp: 1700000000"));
        assert!(!got.contains("my-secret-appid-1234"));
        assert!(!got.contains("IapXXPxwn07tFqirPiztFm8PSrDNQ3FbT2qqox71Zl0="));

        let json_line =
            r#"{"appId":"raw-app-id","appSecret":"raw-app-secret","appIdPreview":"my-s…34"}"#;
        let got_json = redact_text(json_line);
        assert!(got_json.contains(r#""appId":"<redacted>""#));
        assert!(got_json.contains(r#""appSecret":"<redacted>""#));
        assert!(got_json.contains(r#""appIdPreview":"my-s…34""#));
        assert!(!got_json.contains("raw-app-id"));
        assert!(!got_json.contains("raw-app-secret"));
    }
}
