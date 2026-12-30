use std::collections::HashSet;
use std::net::UdpSocket;
use std::time::{Duration, Instant};

use nsh_core::prelude::*;

/// Emby & Jellyfin LAN server discovery via UDP port 7359 broadcast.
#[module]
pub struct LanDiscovery;

#[module]
impl LanDiscovery {
    /// Broadcasts an Emby discovery probe and returns a JSON array of raw server JSON objects.
    pub async fn discover_emby_servers(timeout_ms: u32) -> String {
        crate::blocking::run_on_thread(move || discover_emby_servers_sync(timeout_ms)).await
    }

    /// Broadcasts both Emby (`"who is EmbyServer?"`) and Jellyfin (`"who is JellyfinServer?"`)
    /// discovery probes over separate UDP sockets on port 7359, tagging each response with
    /// `"Kind": "emby"` or `"Kind": "jellyfin"`.
    pub async fn discover_media_servers(timeout_ms: u32) -> String {
        crate::blocking::run_on_thread(move || discover_media_servers_sync(timeout_ms)).await
    }
}

fn discover_emby_servers_sync(timeout_ms: u32) -> String {
    let clamped_ms = timeout_ms.clamp(200, 3000);
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
        return "[]".to_owned();
    };
    if socket.set_broadcast(true).is_err() {
        return "[]".to_owned();
    }
    let _ = socket.set_read_timeout(Some(Duration::from_millis(120)));
    let _ = socket.send_to(b"who is EmbyServer?", "255.255.255.255:7359");

    let deadline = Instant::now() + Duration::from_millis(u64::from(clamped_ms));
    let mut buf = [0u8; 4096];
    let mut raw_packets = Vec::new();

    while Instant::now() < deadline {
        match socket.recv_from(&mut buf) {
            Ok((len, _addr)) => {
                if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                    raw_packets.push(text.to_owned());
                }
            }
            Err(_) => continue,
        }
    }

    dedup_discovery_packets(&raw_packets)
}

fn discover_media_servers_sync(timeout_ms: u32) -> String {
    let clamped_ms = timeout_ms.clamp(200, 3000);
    let probes: [(&str, &[u8]); 2] = [
        ("emby", b"who is EmbyServer?"),
        ("jellyfin", b"who is JellyfinServer?"),
    ];
    let mut sockets: Vec<(&str, UdpSocket)> = Vec::new();
    for (kind, payload) in probes {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
            && sock.set_broadcast(true).is_ok()
            && sock.set_nonblocking(true).is_ok()
            && sock.send_to(payload, "255.255.255.255:7359").is_ok()
        {
            sockets.push((kind, sock));
        }
    }
    if sockets.is_empty() {
        return "[]".to_owned();
    }

    const MAX_DISCOVERY_PACKETS: usize = 128;
    let deadline = Instant::now() + Duration::from_millis(u64::from(clamped_ms));
    let mut buf = [0u8; 4096];
    let mut tagged_packets: Vec<(&str, String)> = Vec::new();

    while Instant::now() < deadline && tagged_packets.len() < MAX_DISCOVERY_PACKETS {
        let mut got_any = false;
        for (kind, sock) in &sockets {
            while tagged_packets.len() < MAX_DISCOVERY_PACKETS {
                match sock.recv_from(&mut buf) {
                    Ok((len, _addr)) => {
                        got_any = true;
                        if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                            tagged_packets.push((*kind, text.to_owned()));
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        if !got_any {
            std::thread::sleep(Duration::from_millis(15));
        }
    }

    dedup_tagged_discovery_packets(&tagged_packets)
}

fn dedup_discovery_packets(packets: &[String]) -> String {
    let mut seen = HashSet::new();
    let mut valid_objects = Vec::new();
    for raw in packets {
        let trimmed = raw.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') && seen.insert(trimmed.to_owned()) {
            valid_objects.push(trimmed);
        }
    }
    format!("[{}]", valid_objects.join(","))
}

fn dedup_tagged_discovery_packets(packets: &[(&str, String)]) -> String {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut out: Vec<serde_json::Value> = Vec::new();
    for (kind, raw) in packets {
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(raw.trim()) else {
            continue;
        };
        let Some(obj) = val.as_object_mut() else {
            continue;
        };
        let id = obj
            .get("Id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let address = obj
            .get("Address")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if id.is_empty() || address.is_empty() {
            continue;
        }
        if !seen.insert(((*kind).to_owned(), id.to_owned())) {
            continue;
        }
        obj.insert(
            "Kind".to_owned(),
            serde_json::Value::String((*kind).to_owned()),
        );
        out.push(val);
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_discovery_packets_filters_invalid_and_duplicates() {
        let packets = vec![
            r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"}"#.to_owned(),
            r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"}"#.to_owned(),
            "not json".to_owned(),
            r#"{"Address":"http://192.168.1.9:8096","Id":"srv2","Name":"Studio"}"#.to_owned(),
        ];
        let joined = dedup_discovery_packets(&packets);
        assert_eq!(
            joined,
            r#"[{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"},{"Address":"http://192.168.1.9:8096","Id":"srv2","Name":"Studio"}]"#
        );
    }

    #[test]
    fn dedup_tagged_discovery_packets_injects_kind_and_dedups_per_kind_and_id() {
        let packets = vec![
            (
                "emby",
                r#"{"Id":"srv1","Name":"Missing Address"}"#.to_owned(),
            ),
            (
                "emby",
                r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home Emby"}"#
                    .to_owned(),
            ),
            (
                "emby",
                r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Duplicate"}"#
                    .to_owned(),
            ),
            (
                "jellyfin",
                r#"{"Address":"http://192.168.1.9:8096","Id":"srv1","Name":"Home Jellyfin"}"#
                    .to_owned(),
            ),
            ("jellyfin", "malformed".to_owned()),
            (
                "jellyfin",
                r#"{"Address":"http://192.168.1.10:8096","Id":"","Name":"Empty"}"#.to_owned(),
            ),
        ];
        let json = dedup_tagged_discovery_packets(&packets);
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["Kind"], "emby");
        assert_eq!(parsed[0]["Name"], "Home Emby");
        assert_eq!(parsed[1]["Kind"], "jellyfin");
        assert_eq!(parsed[1]["Name"], "Home Jellyfin");
    }
}
