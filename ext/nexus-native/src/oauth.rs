use std::io::{Read, Write};
use std::net::TcpListener;
#[cfg(not(windows))]
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use nsh_core::prelude::*;

use crate::blocking::run_on_thread;

static OAUTH_LISTENER: Mutex<Option<(String, TcpListener)>> = Mutex::new(None);

/// Localhost OAuth2 callback listener and system browser launcher for third-party trackers.
#[module]
pub struct OAuthCallback;

#[module]
impl OAuthCallback {
    /// Opens an HTTP(S) authorization URL in the system browser.
    pub fn open_browser(url: String) -> bool {
        let trimmed = url.trim();
        if trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '"')
            || !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        {
            return false;
        }
        #[cfg(windows)]
        {
            use std::ptr::{null, null_mut};
            use windows_sys::Win32::UI::{
                Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL,
            };
            let url: Vec<_> = trimmed.encode_utf16().chain([0]).collect();
            // Pass the URL as a single shell target, with no command interpreter.
            let result = unsafe {
                ShellExecuteW(
                    null_mut(),
                    windows_sys::core::w!("open"),
                    url.as_ptr(),
                    null(),
                    null(),
                    SW_SHOWNORMAL,
                )
            };
            (result as isize) > 32
        }
        #[cfg(target_os = "macos")]
        {
            Command::new("open")
                .arg(trimmed)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .is_ok()
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            Command::new("xdg-open")
                .arg(trimmed)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .is_ok()
        }
    }

    /// Reserve the loopback port before launching the browser.
    pub fn listen(port: u16, state: String) -> bool {
        let Ok(mut slot) = OAUTH_LISTENER.lock() else {
            return false;
        };
        if slot.is_some() || state.is_empty() || port == 0 {
            return false;
        }
        let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) else {
            return false;
        };
        if listener.set_nonblocking(true).is_err() {
            return false;
        }
        *slot = Some((state, listener));
        true
    }

    /// Release only the listener owned by this authorization.
    pub fn cancel(state: String) {
        if let Ok(mut slot) = OAUTH_LISTENER.lock()
            && slot.as_ref().is_some_and(|(current, _)| current == &state)
        {
            *slot = None;
        }
    }

    /// Poll the reserved port without keeping it alive after cancellation.
    pub async fn await_callback(
        expected_state: String,
        timeout_secs: u32,
        messages: String,
    ) -> String {
        let timeout = Duration::from_secs(u64::from(timeout_secs.clamp(5, 300)));
        let page = CallbackMessages::from_json(&messages);
        run_on_thread(move || {
            let result = wait_for_redirect(&expected_state, timeout, &page, || {
                let slot = OAUTH_LISTENER.lock().ok()?;
                let (state, listener) = slot.as_ref()?;
                (state == &expected_state).then(|| listener.accept())
            });
            Self::cancel(expected_state);
            result
        })
        .await
    }
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

#[derive(Debug, PartialEq)]
struct OAuthFailure {
    code: &'static str,
    detail: String,
}

impl OAuthFailure {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

#[derive(Default)]
struct CallbackMessages {
    success_title: String,
    success_heading: String,
    success_body: String,
    error_title: String,
    error_heading: String,
    error_body: String,
}

impl CallbackMessages {
    fn from_json(raw: &str) -> Self {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
            return Self::default();
        };
        let text = |key: &str| {
            value
                .get(key)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned()
        };
        Self {
            success_title: text("successTitle"),
            success_heading: text("successHeading"),
            success_body: text("successBody"),
            error_title: text("errorTitle"),
            error_heading: text("errorHeading"),
            error_body: text("errorBody"),
        }
    }
}

fn oauth_error_json(code: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!(r#"{{"ok":false,"error":"{}"}}"#, json_escape(code))
    } else {
        format!(
            r#"{{"ok":false,"error":"{}","detail":"{}"}}"#,
            json_escape(code),
            json_escape(detail)
        )
    }
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

fn callback_page(title: &str, heading: &str, body: &str) -> String {
    let title = html_escape(title);
    let heading = html_escape(heading);
    let body = html_escape(body);
    if body.is_empty() {
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body><h2>{heading}</h2></body></html>"
        )
    } else {
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body style=\"font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0\"><div style=\"text-align:center\"><h2>{heading}</h2><p style=\"color:#a1a1aa\">{body}</p></div></body></html>"
        )
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_oauth_query_from_request(
    request: &str,
    expected_state: &str,
) -> Result<(String, String), OAuthFailure> {
    let first_line = request.lines().next().unwrap_or("");
    let target = first_line.split_whitespace().nth(1).unwrap_or("");
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");

    let mut code = None;
    let mut state = String::new();
    let mut error = None;
    let mut error_desc = None;

    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let val = percent_decode(v);
        match k {
            "code" => code = Some(val),
            "state" => state = val,
            "error" => error = Some(val),
            "error_description" => error_desc = Some(val),
            _ => {}
        }
    }

    if let Some(err) = error {
        let detail = error_desc.unwrap_or(err);
        return Err(OAuthFailure::new("denied", detail));
    }

    if !expected_state.is_empty() && state != expected_state {
        return Err(OAuthFailure::new("state_mismatch", ""));
    }

    match code.filter(|c| !c.trim().is_empty()) {
        Some(c) => Ok((c, state)),
        None => Err(OAuthFailure::new("missing_code", "")),
    }
}

#[cfg(test)]
fn accept_oauth_on_listener(
    listener: &TcpListener,
    expected_state: &str,
    timeout: Duration,
) -> String {
    let _ = listener.set_nonblocking(true);
    wait_for_redirect(
        expected_state,
        timeout,
        &CallbackMessages::default(),
        || Some(listener.accept()),
    )
}

fn wait_for_redirect(
    expected_state: &str,
    timeout: Duration,
    page: &CallbackMessages,
    accept: impl Fn() -> Option<std::io::Result<(std::net::TcpStream, std::net::SocketAddr)>>,
) -> String {
    let deadline = Instant::now() + timeout;

    while Instant::now() < deadline {
        let Some(incoming) = accept() else {
            return oauth_error_json("cancelled", "");
        };
        match incoming {
            Ok((mut stream, _addr)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                if req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .is_some_and(|target| target == "/favicon.ico")
                {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    let _ = stream.flush();
                    continue;
                }
                let parsed = parse_oauth_query_from_request(&req, expected_state);

                let (status_line, body) = match &parsed {
                    Ok(_) => (
                        "HTTP/1.1 200 OK",
                        callback_page(
                            &page.success_title,
                            &page.success_heading,
                            &page.success_body,
                        ),
                    ),
                    Err(_) => (
                        "HTTP/1.1 400 Bad Request",
                        callback_page(&page.error_title, &page.error_heading, &page.error_body),
                    ),
                };

                let response = format!(
                    "{status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();

                return match parsed {
                    Ok((code, state)) => format!(
                        r#"{{"ok":true,"code":"{}","state":"{}"}}"#,
                        json_escape(&code),
                        json_escape(&state)
                    ),
                    Err(failure) => oauth_error_json(failure.code, &failure.detail),
                };
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(40));
            }
            Err(err) => return oauth_error_json("listen_failed", &err.to_string()),
        }
    }

    oauth_error_json("timeout", "")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_rejects_non_web_schemes_and_embedded_control_characters() {
        for url in [
            "file:///local",
            "javascript:alert(1)",
            "https://example.test/\0hidden",
            "http://example.test/\r\nextra",
        ] {
            assert!(!OAuthCallback::open_browser(url.to_owned()));
        }
    }

    #[test]
    fn oauth_query_parser_validates_state_and_errors() {
        let ok = parse_oauth_query_from_request(
            "GET /callback?code=abc%2B123&state=st-9 HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "st-9",
        );
        assert_eq!(ok, Ok(("abc+123".to_owned(), "st-9".to_owned())));

        let mismatch = parse_oauth_query_from_request(
            "GET /callback?code=abc&state=wrong HTTP/1.1\r\n\r\n",
            "st-9",
        );
        assert!(mismatch.is_err());

        let denied = parse_oauth_query_from_request(
            "GET /callback?error=access_denied&error_description=user+cancelled HTTP/1.1\r\n\r\n",
            "st-9",
        );
        let denied = denied.unwrap_err();
        assert_eq!(denied.code, "denied");
        assert!(denied.detail.contains("user cancelled"));
    }

    #[test]
    fn oauth_callback_listener_accepts_loopback_redirect() {
        use std::net::TcpStream;

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            let req =
                "GET /callback?code=tok_xyz&state=state_42 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
            stream.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            let _ = stream.read_to_string(&mut resp);
            resp
        });

        let result = accept_oauth_on_listener(&listener, "state_42", Duration::from_secs(3));
        let http_resp = client.join().unwrap();

        assert!(http_resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(result, r#"{"ok":true,"code":"tok_xyz","state":"state_42"}"#);
    }
}
